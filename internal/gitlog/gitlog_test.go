package gitlog

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestLastCommitsAndHeadCache(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("Git unavailable:", err)
	}
	ctx := context.Background()
	repo := t.TempDir()
	dir := filepath.Join(repo, "tasks")
	if err := os.MkdirAll(filepath.Join(dir, "archive"), 0755); err != nil {
		t.Fatal(err)
	}
	git := func(date string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_DATE="+date, "GIT_COMMITTER_DATE="+date)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	write := func(name, contents string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(contents), 0644); err != nil {
			t.Fatal(err)
		}
	}
	commit := func(date string) {
		t.Helper()
		git("", "add", ".")
		git(date, "-c", "user.name=MK test", "-c", "user.email=mk@example.test", "-c", "commit.gpgSign=false", "commit", "-m", "Update tasks")
	}
	assertDate := func(dates map[string]time.Time, name, want string) {
		t.Helper()
		if got := dates[name].Format(time.RFC3339); got != want {
			t.Errorf("%s date = %s, want %s", name, got, want)
		}
	}

	git("", "init")
	dates, err := LastCommits(ctx, dir)
	if err != nil || len(dates) != 0 {
		t.Fatalf("unborn repo: dates = %v, error = %v", dates, err)
	}
	const first = "2025-01-01T00:00:00Z"
	const second = "2026-01-01T00:00:00Z"
	const third = "2026-02-01T00:00:00Z"
	write("a.md", "first")
	write("café.md", "first")
	write("archive/old.md", "first")
	commit(first)
	write("a.md", "second")
	write("b.md", "second")
	commit(second)
	write("untracked.md", "new")

	dates, err = LastCommits(ctx, dir)
	if err != nil || len(dates) != 3 {
		t.Fatalf("dates = %v, error = %v", dates, err)
	}
	assertDate(dates, "a.md", second)
	assertDate(dates, "b.md", second)
	assertDate(dates, "café.md", first)

	cache := NewCache(dir, t.Logf)
	logCalls := 0
	cache.run = func(ctx context.Context, dir string, args ...string) ([]byte, error) {
		if args[0] == "log" {
			logCalls++
		}
		return runGit(ctx, dir, args...)
	}
	assertDate(cache.Get(ctx), "b.md", second)
	assertDate(cache.Get(ctx), "b.md", second)
	if logCalls != 1 {
		t.Fatalf("history calls at unchanged HEAD = %d, want 1", logCalls)
	}
	write("b.md", "third")
	commit(third)
	dates = cache.Get(ctx)
	assertDate(dates, "a.md", second)
	assertDate(dates, "b.md", third)
	if logCalls != 2 {
		t.Fatalf("history calls after HEAD changes = %d, want 2", logCalls)
	}
}

func TestLastCommitsOutsideRepo(t *testing.T) {
	dates, err := LastCommits(context.Background(), t.TempDir())
	if err != nil || len(dates) != 0 {
		t.Fatalf("dates = %v, error = %v", dates, err)
	}
}

func TestCacheLogsLookupFailuresOnce(t *testing.T) {
	for _, failure := range []error{exec.ErrNotFound, context.DeadlineExceeded} {
		t.Run(failure.Error(), func(t *testing.T) {
			warnings := 0
			cache := NewCache(t.TempDir(), func(string, ...any) { warnings++ })
			cache.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
				if args[0] == "rev-parse" && errors.Is(failure, context.DeadlineExceeded) {
					return []byte("true\nhead"), nil
				}
				return nil, failure
			}
			for i := 0; i < 2; i++ {
				if dates := cache.Get(context.Background()); len(dates) != 0 {
					t.Fatalf("dates after %v = %v", failure, dates)
				}
			}
			if warnings != 1 {
				t.Fatalf("warnings = %d, want 1", warnings)
			}
		})
	}
}
