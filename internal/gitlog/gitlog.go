// Package gitlog reads commit dates for files in an MK task directory.
package gitlog

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const lookupTimeout = 5 * time.Second

type gitRunner func(ctx context.Context, dir string, args ...string) ([]byte, error)

func runGit(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(cmd.Environ(), "LC_ALL=C")
	// A child of Git can hold the output pipe open after the deadline kills Git.
	cmd.WaitDelay = time.Second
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

// noHistory reports whether a failed HEAD lookup is confirmed to mean that
// there is no history. Git answers a damaged or unreadable repository like a
// missing one or an unborn branch, so neither answer is enough by itself.
func noHistory(ctx context.Context, dir string, run gitRunner, err error) bool {
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		return false
	}
	if exit.ExitCode() == 1 {
		// An unborn branch or a broken ref. Only log tells them apart.
		_, err = run(ctx, dir, "log", "-1", "--format=%H")
		return errors.As(err, &exit) && bytes.Contains(exit.Stderr, []byte("does not have any commits yet"))
	}
	return bytes.Contains(exit.Stderr, []byte("not a git repository")) && !hasGitEntry(dir)
}

// hasGitEntry reports whether dir or a parent has a .git entry, or may have one
// that cannot be checked.
func hasGitEntry(dir string) bool {
	dir, err := filepath.Abs(dir)
	if err == nil {
		dir, err = filepath.EvalSymlinks(dir)
	}
	if err != nil {
		return true
	}
	for {
		if _, err := os.Lstat(filepath.Join(dir, ".git")); !errors.Is(err, fs.ErrNotExist) {
			return true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return false
		}
		dir = parent
	}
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

// Cache serves the last history it read and refreshes it in the background, so
// Git never delays a caller. Returned maps must be treated as read-only.
type Cache struct {
	mu         sync.Mutex
	dir        string
	head       string // the commit that dates were read from
	dates      map[string]time.Time
	failed     string        // HEAD, if its history could not be read
	refreshing chan struct{} // closed when the refresh ends; nil when idle
	run        gitRunner
	logf       func(string, ...any)
	warn       sync.Once
}

// NewCache returns an empty cache for the task directory. The first Get starts
// the first read.
func NewCache(dir string, logf func(string, ...any)) *Cache {
	return &Cache{dir: dir, run: runGit, logf: logf}
}

// Get returns the last dates read, which are nil until a read succeeds, and
// starts a refresh unless one is already running. It does not wait for Git.
func (c *Cache) Get(ctx context.Context) map[string]time.Time {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.refreshing == nil {
		c.refreshing = make(chan struct{})
		// The refresh outlives the request that started it.
		go c.refresh(context.WithoutCancel(ctx), c.refreshing)
	}
	return c.dates
}

// refresh is the only writer of the cached history, and only one runs at a time.
func (c *Cache) refresh(ctx context.Context, done chan struct{}) {
	ctx, cancel := context.WithTimeout(ctx, lookupTimeout)
	defer cancel()
	defer func() {
		c.mu.Lock()
		c.refreshing = nil
		c.mu.Unlock()
		close(done)
	}()

	head, err := headCommit(ctx, c.dir, c.run)
	absent := head == "" && (err == nil || noHistory(ctx, c.dir, c.run, err))
	if absent {
		c.store("", nil)
	}
	// A failure is remembered only until HEAD is seen to change.
	if (absent || err == nil) && head != c.failed {
		c.failed = ""
	}
	if err == nil && head != "" && head != c.head && head != c.failed {
		var dates map[string]time.Time
		dates, err = readHistory(ctx, c.dir, head, c.run)
		if err == nil {
			c.store(head, dates)
		} else {
			c.failed = head
		}
	}
	var exit *exec.ExitError
	if err != nil && c.logf != nil && !(errors.As(err, &exit) && exit.ExitCode() == 1) {
		c.warn.Do(func() { c.logf("Git commit dates unavailable for %s: %v", c.dir, err) })
	}
}

func (c *Cache) store(head string, dates map[string]time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.head, c.dates = head, dates
}
