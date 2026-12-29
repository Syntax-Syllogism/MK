package board

import (
	"log"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

type Options struct {
	// Logf receives warnings. Nil uses log.Printf.
	Logf func(format string, args ...any)
}
type Snapshot struct {
	Archived map[string]bool
	Columns  []string
	Tasks    []Task
	Dir      string
}
type Store struct {
	dir  string
	opts Options
	mu   sync.RWMutex
	// Serialize file reads/writes so a scan cannot replace a newer Apply result.
	ioMu sync.Mutex
	// The last error logged for each file that failed to parse. Guarded by ioMu.
	parseErrors map[string]string
	tasks      []Task
	columns    []string
	archiveDir string
	archived   map[string]bool
}

// Open creates the task directory, reads its tasks, and bootstraps then loads
// its config.
func Open(dir string, opts Options) (*Store, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0755); err != nil {
		return nil, err
	}
	s := &Store{dir: abs, opts: opts}
	// Nothing else holds the store yet, so no locking is needed. The tasks come
	// first: a new config takes its columns from their statuses.
	if s.tasks, err = s.readTasks(); err != nil {
		s.logf("Initial scan error: %v", err)
	}
	if err := s.bootstrapIfAbsent(); err != nil {
		s.logf("Config bootstrap error: %v", err)
	}
	if err := s.ReloadConfig(); err != nil {
		s.logf("Config load error: %v", err)
	}
	// The config names the archive directory, so this follows it.
	if s.archived, err = s.scanArchived(); err != nil {
		s.logf("Archive scan error: %v", err)
	}
	return s, nil
}
func (s *Store) logf(format string, args ...any) {
	if s.opts.Logf != nil {
		s.opts.Logf(format, args...)
		return
	}
	log.Printf(format, args...)
}
func (s *Store) Dir() string { return s.dir }

// Snapshot returns independent copies, including slices and order pointers.
func (s *Store) Snapshot() Snapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	tasks := cloneTasks(s.tasks)
	return Snapshot{Columns: append([]string(nil), s.columns...), Tasks: tasks, Dir: s.dir, Archived: maps.Clone(s.archived)}
}
func cloneTasks(tasks []Task) []Task {
	if tasks == nil {
		return nil
	}
	result := append([]Task{}, tasks...)
	for i := range result {
		result[i].Tags = slices.Clone(tasks[i].Tags)
		result[i].DependsOn = slices.Clone(tasks[i].DependsOn)
		if tasks[i].Order != nil {
			order := *tasks[i].Order
			result[i].Order = &order
		}
	}
	return result
}

func (s *Store) TaskPath(file string) (string, error) {
	if file == "" {
		return "", ErrMissingFile
	}
	if !filepath.IsLocal(file) || file == "." || file != filepath.Base(file) {
		return "", ErrInvalidFile
	}
	return filepath.Join(s.dir, file), nil
}

func (s *Store) Scan() error {
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	return s.scanLocked()
}

func (s *Store) scanLocked() error {
	tasks, err := s.readTasks()
	if err != nil {
		return err
	}
	archived, archiveErr := s.scanArchived()
	s.mu.Lock()
	s.tasks = tasks
	s.archived = archived
	s.mu.Unlock()

	return archiveErr
}

func (s *Store) readTasks() ([]Task, error) {
	files, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}

	var newTasks []Task
	// Rebuilt on each read, so a file that recovers or goes away is forgotten.
	parseErrors := make(map[string]string)
	report := func(name, message string) {
		parseErrors[name] = message
		if s.parseErrors[name] != message {
			s.logf("Error parsing %s: %s", name, message)
		}
	}
	for _, f := range files {
		if f.Type().IsRegular() && strings.HasSuffix(f.Name(), ".md") {
			task, err := ParseTask(filepath.Join(s.dir, f.Name()))
			if err != nil {
				report(f.Name(), err.Error())
				continue
			}
			if task.ParseError != "" {
				report(f.Name(), task.ParseError)
			}
			newTasks = append(newTasks, task)
		}
	}
	s.parseErrors = parseErrors
	return newTasks, nil
}
