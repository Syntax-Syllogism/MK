package board

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"

	"gopkg.in/yaml.v3"
)

type UpdateRequest struct {
	File    string
	Content *string
	Status  string
	Order   *float64
	Tags    []string
	Unset   []string
	// Restore is a TUI-only, hash-guarded byte-exact undo. It can change only
	// status, order and tags; the body and other frontmatter must match.
	Restore      []byte
	ExpectedHash *[32]byte
}

var (
	ErrConflictFile       = errors.New("file contains Git conflict markers")
	ErrChanged            = errors.New("file changed since action")
	ErrInvalidRestore     = errors.New("restore may only change status, order and tags")
	ErrMissingFile        = errors.New("missing file")
	ErrInvalidFile        = errors.New("invalid file")
	ErrInvalidUnset       = errors.New("invalid unset key")
	ErrConflictStatus     = errors.New("CONFLICT is a derived status and cannot be assigned")
	ErrOtherStatus        = errors.New("OTHER is a diagnostic bucket and cannot be assigned")
	ErrNothingToUpdate    = errors.New("Nothing to update: at least one of status, order, content, or tags is required")
	ErrInvalidFrontmatter = errors.New("Invalid frontmatter")
	ErrEmptyClobber       = errors.New("Refusing to write an empty file over existing content")
)

func (s *Store) Apply(req UpdateRequest) error {
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	return s.applyLocked(req)
}

func (s *Store) applyLocked(req UpdateRequest) error {
	return s.applyWithHashLocked(req, nil)
}

func (s *Store) applyWithHashLocked(req UpdateRequest, writtenHash *[32]byte) error {
	for _, key := range req.Unset {
		switch key {
		case "status":
			if req.Status != "" {
				return ErrInvalidUnset
			}
		case "order":
			if req.Order != nil {
				return ErrInvalidUnset
			}
		case "tags":
			if req.Tags != nil {
				return ErrInvalidUnset
			}
		default:
			return ErrInvalidUnset
		}
	}
	if req.Status == StatusConflict {
		return ErrConflictStatus
	}
	if req.Status == StatusOther {
		return ErrOtherStatus
	}
	if req.Status == "" && req.Order == nil && req.Content == nil && req.Tags == nil && len(req.Unset) == 0 && req.Restore == nil {
		return ErrNothingToUpdate
	}

	path, err := s.TaskPath(req.File)
	if err != nil {
		return err
	}

	existing, err := readRegularFile(path)
	if err != nil {
		if req.ExpectedHash != nil && errors.Is(err, os.ErrNotExist) {
			return ErrChanged
		}
		return fmt.Errorf("read %s: %w", path, err)
	}

	if req.ExpectedHash != nil && sha256.Sum256(existing) != *req.ExpectedHash {
		return ErrChanged
	}
	original := string(existing)
	if hasConflict(original) {
		return ErrConflictFile
	}
	var newContent string
	if req.Restore != nil {
		if req.ExpectedHash == nil || !validRestore(existing, req.Restore) {
			return ErrInvalidRestore
		}
		newContent = string(req.Restore)
	} else {
		newContent, err = updatedTaskText(original, req)
		if err != nil {
			return err
		}
	}
	// Belt-and-braces: never let a computed-empty write clobber a non-empty file
	// when nobody actually asked for an empty body (req.Content == nil means the
	// caller sent no content key at all, not that they explicitly emptied it).
	if newContent == "" && len(existing) > 0 && req.Content == nil && req.Restore == nil {
		return ErrEmptyClobber
	}

	if newContent != original {
		if err := writeFileAtomic(path, []byte(newContent), 0644); err != nil {
			return fmt.Errorf("write %s: %w", path, err)
		}
	}

	task := parseTask(path, []byte(newContent))
	if writtenHash != nil {
		*writtenHash = task.Hash
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.tasks {
		if s.tasks[i].File == req.File {
			s.tasks[i] = task
			return nil
		}
	}
	s.tasks = append(s.tasks, task)
	return nil
}

// ApplyBatch serializes a multi-file action and rolls back completed writes if
// a later write fails. This includes DropOrder's unordered-tail updates.
func (s *Store) ApplyBatch(requests []UpdateRequest) error {
	_, err := s.ApplyBatchWithHashes(requests)
	return err
}

// ApplyBatchWithHashes returns hashes of the bytes written, in request order.
// Callers can record guarded undo without a fallible post-write disk read.
// On failure it returns no hashes and uses ApplyBatch's rollback behavior.
func (s *Store) ApplyBatchWithHashes(requests []UpdateRequest) ([][32]byte, error) {
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	return s.applyBatchLocked(requests)
}

func (s *Store) applyBatchLocked(requests []UpdateRequest) ([][32]byte, error) {
	hashes := make([][32]byte, len(requests))
	if len(requests) == 1 {
		if err := s.applyWithHashLocked(requests[0], &hashes[0]); err != nil {
			return nil, err
		}
		return hashes, nil
	}
	originals := make(map[string][]byte)
	for _, req := range requests {
		path, err := s.TaskPath(req.File)
		if err != nil {
			return nil, err
		}
		data, err := readRegularFile(path)
		if err != nil {
			return nil, err
		}
		if req.ExpectedHash != nil && sha256.Sum256(data) != *req.ExpectedHash {
			return nil, ErrChanged
		}
		originals[req.File] = data
	}
	before := s.Snapshot()
	for i, req := range requests {
		if err := s.applyWithHashLocked(req, &hashes[i]); err != nil {
			var rollbackErr error
			for j := i - 1; j >= 0; j-- {
				file := requests[j].File
				original, pending := originals[file]
				if !pending {
					continue
				}
				delete(originals, file)
				path, _ := s.TaskPath(file)
				current, readErr := readRegularFile(path)
				if readErr != nil {
					rollbackErr = errors.Join(rollbackErr, readErr)
				} else if sha256.Sum256(current) != hashes[j] {
					rollbackErr = errors.Join(rollbackErr, ErrChanged)
				} else if !bytes.Equal(current, original) {
					rollbackErr = errors.Join(rollbackErr, writeFileAtomic(path, original, 0644))
				}
			}
			if rollbackErr == nil {
				s.mu.Lock()
				s.tasks = before.Tasks
				s.mu.Unlock()
			} else {
				rollbackErr = errors.Join(rollbackErr, s.scanLocked())
			}
			return nil, errors.Join(err, rollbackErr)
		}
	}
	return hashes, nil
}

func restoreParts(data []byte) (map[string]interface{}, string, error) {
	text := string(data)
	parts, ok := splitFrontmatter(text)
	fm := map[string]interface{}{}
	body := text
	if ok {
		if err := yaml.Unmarshal([]byte(parts.yaml), &fm); err != nil {
			return nil, "", err
		}
		body = parts.body
	} else {
		body = strings.TrimPrefix(body, utf8BOM)
	}
	if fm == nil {
		fm = map[string]interface{}{}
	}
	for _, key := range []string{"status", "order", "tags"} {
		delete(fm, key)
	}
	return fm, body, nil
}
func validRestore(existing, original []byte) bool {
	if bytes.Equal(existing, original) {
		return true
	}
	a, bodyA, errA := restoreParts(existing)
	b, bodyB, errB := restoreParts(original)
	return errA == nil && errB == nil && bodyA == bodyB && reflect.DeepEqual(a, b)
}
