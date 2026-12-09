// Package gitlog reads commit dates for files in an MK task directory.
package gitlog

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const lookupTimeout = 5 * time.Second

type gitRunner func(ctx context.Context, dir string, args ...string) ([]byte, error)

func runGit(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(cmd.Environ(), "LC_ALL=C")
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return out, err
}

func headCommit(ctx context.Context, dir string, run gitRunner) (string, error) {
	out, err := run(ctx, dir, "rev-parse", "--is-inside-work-tree", "--verify", "--quiet", "HEAD")
	head, insideWorkTree := strings.CutPrefix(string(out), "true\n")
	if !insideWorkTree {
		return "", err
	}
	return strings.TrimSpace(head), err
}

// LastCommits returns committer dates keyed by file name. A directory without
// Git history, or a lookup that exceeds its deadline, returns an empty map.
func LastCommits(ctx context.Context, dir string) (map[string]time.Time, error) {
	ctx, cancel := context.WithTimeout(ctx, lookupTimeout)
	defer cancel()
	head, err := headCommit(ctx, dir, runGit)
	if head == "" && err == nil {
		return map[string]time.Time{}, nil
	}
	var dates map[string]time.Time
	if err == nil {
		dates, err = readHistory(ctx, dir, head, runGit)
	}
	if err == nil {
		return dates, nil
	}
	var exit *exec.ExitError
	if errors.Is(err, exec.ErrNotFound) || errors.Is(err, context.DeadlineExceeded) ||
		(errors.As(err, &exit) && (exit.ExitCode() == 1 || bytes.Contains(exit.Stderr, []byte("not a git repository")))) {
		return map[string]time.Time{}, nil
	}
	return nil, err
}

func readHistory(ctx context.Context, dir, head string, run gitRunner) (map[string]time.Time, error) {
	out, err := run(ctx, dir, "log", "--format=%x00%cI", "--name-only", "-z", "--relative", "--no-renames", "--no-show-signature", head, "--", ".")
	if err != nil {
		return nil, err
	}

	// With -z, paths are literal and NUL-terminated. An empty field starts a
	// commit header, and Git prefixes the first path of each commit with LF.
	dates := make(map[string]time.Time)
	var date time.Time
	firstPath := false
	for len(out) > 0 {
		var field []byte
		field, out, _ = bytes.Cut(out, []byte{0})
		if len(field) == 0 {
			field, out, _ = bytes.Cut(out, []byte{0})
			date, err = time.Parse(time.RFC3339, string(field))
			if err != nil {
				return nil, fmt.Errorf("read Git committer date: %w", err)
			}
			firstPath = true
			continue
		}
		if firstPath {
			field = bytes.TrimPrefix(field, []byte{'\n'})
			firstPath = false
		}
		if len(field) > 0 && !bytes.ContainsRune(field, '/') {
			name := string(field)
			if _, seen := dates[name]; !seen {
				dates[name] = date
			}
		}
	}
	return dates, nil
}

// Cache reuses history for the same HEAD. Returned maps must be treated as read-only.
type Cache struct {
	mu    sync.Mutex
	dir   string
	head  string
	dates map[string]time.Time
	run   gitRunner
	logf  func(string, ...any)
	warn  sync.Once
}

func NewCache(dir string, logf func(string, ...any)) *Cache {
	return &Cache{dir: dir, run: runGit, logf: logf}
}

func (c *Cache) Get(ctx context.Context) map[string]time.Time {
	if c == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, lookupTimeout)
	defer cancel()
	c.mu.Lock()
	defer c.mu.Unlock()
	head, err := headCommit(ctx, c.dir, c.run)
	if head == "" && err == nil {
		return nil
	}
	if err == nil && head == c.head {
		return c.dates
	}
	if err == nil {
		var dates map[string]time.Time
		dates, err = readHistory(ctx, c.dir, head, c.run)
		if err == nil {
			c.head, c.dates = head, dates
			return dates
		}
	}
	var exit *exec.ExitError
	if c.logf != nil && !errors.Is(err, context.Canceled) && !(errors.As(err, &exit) && exit.ExitCode() == 1) {
		c.warn.Do(func() { c.logf("Git commit dates unavailable for %s: %v", c.dir, err) })
	}
	return nil
}
