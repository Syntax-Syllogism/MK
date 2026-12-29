package gitlog

import (
	"context"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// settle waits for the running refresh, if any, to end.
func settle(t *testing.T, c *Cache) {
	t.Helper()
	c.mu.Lock()
	done := c.refreshing
	c.mu.Unlock()
	if done == nil {
		return
	}
	select {
	case <-done:
	case <-time.After(2 * lookupTimeout):
		t.Fatal("refresh did not end")
	}
}

// fresh starts a refresh, waits for it, and returns what the next caller sees.
func fresh(t *testing.T, c *Cache) map[string]time.Time {
	t.Helper()
	c.Get(context.Background())
	settle(t, c)
	dates := c.Get(context.Background())
	settle(t, c)
	return dates
}

func TestCacheReadsHistoryOncePerHead(t *testing.T) {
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
	cache := NewCache(dir, t.Logf)
	logCalls := 0
	cache.run = func(ctx context.Context, dir string, args ...string) ([]byte, error) {
		if args[0] == "log" && args[1] != "-1" { // -1 asks whether HEAD is unborn
			logCalls++
		}
		return runGit(ctx, dir, args...)
	}
	if dates := fresh(t, cache); len(dates) != 0 {
		t.Fatalf("unborn repo: dates = %v", dates)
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

	dates := fresh(t, cache)
	if len(dates) != 3 {
		t.Fatalf("dates = %v", dates)
	}
	assertDate(dates, "a.md", second)
	assertDate(dates, "b.md", second)
	assertDate(dates, "café.md", first)

	assertDate(fresh(t, cache), "b.md", second)
	assertDate(fresh(t, cache), "b.md", second)
	if logCalls != 1 {
		t.Fatalf("history calls at unchanged HEAD = %d, want 1", logCalls)
	}
	write("b.md", "third")
	commit(third)
	// The call that notices the new HEAD still gets the last good history.
	assertDate(cache.Get(ctx), "b.md", second)
	settle(t, cache)
	dates = fresh(t, cache)
	assertDate(dates, "a.md", second)
	assertDate(dates, "b.md", third)
	if logCalls != 2 {
		t.Fatalf("history calls after HEAD changes = %d, want 2", logCalls)
	}
}

func TestCacheOutsideRepo(t *testing.T) {
	cache := NewCache(t.TempDir(), t.Logf)
	if dates := fresh(t, cache); len(dates) != 0 {
		t.Fatalf("dates = %v", dates)
	}
}

func TestCacheReadsIncrementallyAndAfterRewrite(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("Git unavailable:", err)
	}
	dir := t.TempDir()
	git := func(date string, args ...string) string {
		t.Helper()
		args = append([]string{"-c", "user.name=MK test", "-c", "user.email=mk@example.test", "-c", "commit.gpgSign=false"}, args...)
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_DATE="+date, "GIT_COMMITTER_DATE="+date)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	commit := func(date string, files map[string]string) string {
		t.Helper()
		for name, contents := range files {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(contents), 0644); err != nil {
				t.Fatal(err)
			}
		}
		git(date, "add", ".")
		git(date, "commit", "-m", "Update tasks")
		return git("", "rev-parse", "HEAD")
	}
	const (
		first  = "2025-01-01T00:00:00Z"
		second = "2025-06-01T00:00:00Z"
		third  = "2026-01-01T00:00:00Z"
		fourth = "2026-02-01T00:00:00Z"
	)

	git("", "init")
	git("", "symbolic-ref", "HEAD", "refs/heads/work")
	cache := NewCache(dir, t.Logf)
	var reads []string // what each history read covered
	cache.run = func(ctx context.Context, dir string, args ...string) ([]byte, error) {
		if args[0] == "log" {
			reads = append(reads, args[len(args)-3])
		}
		return runGit(ctx, dir, args...)
	}
	check := func(wantRead string, want map[string]string) {
		t.Helper()
		reads = nil
		dates := fresh(t, cache)
		if !slices.Equal(reads, []string{wantRead}) {
			t.Fatalf("history reads = %q, want %q", reads, wantRead)
		}
		got := map[string]string{}
		for name, date := range dates {
			got[name] = date.UTC().Format(time.RFC3339)
		}
		if !maps.Equal(got, want) {
			t.Fatalf("dates = %v, want %v", got, want)
		}
		full := fresh(t, NewCache(dir, t.Logf))
		if !maps.EqualFunc(dates, full, time.Time.Equal) {
			t.Fatalf("dates = %v, a full read gives %v", dates, full)
		}
	}

	base := commit(first, map[string]string{"a.md": "a", "b.md": "1\n2\n3\n4\n5\n"})
	check(base, map[string]string{"a.md": first, "b.md": first})

	head := commit(third, map[string]string{"b.md": "one\n2\n3\n4\n5\n"})
	check(base+".."+head, map[string]string{"a.md": first, "b.md": third})

	// A merged branch brings in a commit older than one already read.
	git("", "checkout", "-b", "side", base)
	commit(second, map[string]string{"b.md": "1\n2\n3\n4\nfive\n", "c.md": "c"})
	git("", "checkout", "work")
	git(fourth, "merge", "--no-ff", "-m", "Merge side", "side")
	merged := git("", "rev-parse", "HEAD")
	check(merged, map[string]string{"a.md": first, "b.md": third, "c.md": second})

	// A descendant dated before its parents still replaces their date.
	backdated := commit(first, map[string]string{"b.md": "backdated\n"})
	check(merged+".."+backdated, map[string]string{"a.md": first, "b.md": first, "c.md": second})

	// A reset drops those commits, so their dates must go too.
	git("", "reset", "--hard", base)
	rewritten := commit(second, map[string]string{"d.md": "d"})
	check(rewritten, map[string]string{"a.md": first, "b.md": first, "d.md": second})

	// An amend replaces the commit that was read last.
	git(first, "commit", "--amend", "--reset-author", "--no-edit")
	amended := git("", "rev-parse", "HEAD")
	check(amended, map[string]string{"a.md": first, "b.md": first, "d.md": first})
}

func TestCacheGivesHistoryReadsLonger(t *testing.T) {
	repo := &fakeRepo{head: "one"}
	cache := NewCache(t.TempDir(), t.Logf)
	cache.run = func(ctx context.Context, dir string, args ...string) ([]byte, error) {
		deadline, ok := ctx.Deadline()
		if long := time.Until(deadline) > lookupTimeout; !ok || long != (args[0] == "log") {
			t.Errorf("git %s: deadline in %v", args[0], time.Until(deadline))
		}
		return repo.run(ctx, dir, args...)
	}
	fresh(t, cache)
}

func TestCacheLogsEachFailedHistoryRead(t *testing.T) {
	repo := &fakeRepo{head: "one", historyErr: context.DeadlineExceeded}
	warnings := 0
	cache := NewCache(t.TempDir(), func(string, ...any) { warnings++ })
	cache.run = repo.run
	for i, head := range []string{"one", "two", "three"} {
		repo.head = head
		fresh(t, cache)
		fresh(t, cache) // the same HEAD is not read, or logged, again
		if warnings != i+1 {
			t.Fatalf("warnings at %s = %d, want %d", head, warnings, i+1)
		}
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
				if dates := fresh(t, cache); len(dates) != 0 {
					t.Fatalf("dates after %v = %v", failure, dates)
				}
			}
			if warnings != 1 {
				t.Fatalf("warnings = %d, want 1", warnings)
			}
		})
	}
}

// fakeRepo answers like Git for a repository whose HEAD and history the test sets.
type fakeRepo struct {
	head       string
	historyErr error
	logCalls   int
}

func (f *fakeRepo) run(_ context.Context, _ string, args ...string) ([]byte, error) {
	switch args[0] {
	case "rev-parse":
		return []byte("true\n" + f.head + "\n"), nil
	case "merge-base":
		// Every HEAD is unrelated to the last, so each read is a full one.
		return nil, errors.New("not an ancestor")
	}
	f.logCalls++
	if f.historyErr != nil {
		return nil, f.historyErr
	}
	return []byte("\x002026-01-01T00:00:00Z\x00\n" + f.head + ".md\x00"), nil
}

func TestCacheGetDoesNotWaitForGit(t *testing.T) {
	release := make(chan struct{})
	repo := &fakeRepo{head: "one"}
	calls := 0
	cache := NewCache(t.TempDir(), t.Logf)
	cache.run = func(ctx context.Context, dir string, args ...string) ([]byte, error) {
		calls++
		<-release
		return repo.run(ctx, dir, args...)
	}
	returned := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		defer close(returned)
		for i := 0; i < 3; i++ {
			if dates := cache.Get(ctx); dates != nil {
				t.Errorf("dates before the first read = %v", dates)
			}
		}
	}()
	select {
	case <-returned:
	case <-time.After(2 * time.Second):
		t.Fatal("Get blocked on Git")
	}
	cancel() // The request ending must not stop the refresh.
	close(release)
	settle(t, cache)
	if calls != 2 {
		t.Fatalf("Git calls for overlapping reads = %d, want 2", calls)
	}
	if dates := cache.Get(context.Background()); len(dates) != 1 {
		t.Fatalf("dates after the refresh = %v", dates)
	}
	settle(t, cache)
}

func TestCacheRemembersFailuresPerHead(t *testing.T) {
	repo := &fakeRepo{head: "one"}
	cache := NewCache(t.TempDir(), t.Logf)
	cache.run = repo.run
	assertNames := func(want string) {
		t.Helper()
		dates := fresh(t, cache)
		if _, ok := dates[want]; !ok || len(dates) != 1 {
			t.Fatalf("dates = %v, want only %s", dates, want)
		}
	}
	assertNames("one.md")

	repo.head, repo.historyErr = "two", context.DeadlineExceeded
	assertNames("one.md")
	assertNames("one.md")
	if repo.logCalls != 2 {
		t.Fatalf("history calls = %d, want one for each HEAD", repo.logCalls)
	}

	repo.head, repo.historyErr = "three", nil
	assertNames("three.md")
	if repo.logCalls != 3 {
		t.Fatalf("history calls after a new HEAD = %d, want 3", repo.logCalls)
	}

	// Checking the failed branch out again retries it.
	repo.head = "two"
	assertNames("two.md")
}

func TestCacheForgetsFailureWhenHeadChanges(t *testing.T) {
	for name, between := range map[string]string{"cached HEAD": "one", "no history": ""} {
		t.Run(name, func(t *testing.T) {
			repo := &fakeRepo{head: "one"}
			cache := NewCache(t.TempDir(), t.Logf)
			cache.run = repo.run
			fresh(t, cache)

			repo.head, repo.historyErr = "two", context.DeadlineExceeded
			fresh(t, cache)

			repo.head, repo.historyErr = between, nil
			fresh(t, cache)

			repo.head = "two"
			if dates := fresh(t, cache); dates["two.md"].IsZero() {
				t.Fatalf("dates = %v, want two.md after a retry", dates)
			}
		})
	}
}

func TestCacheClearsDatesOnlyWithoutHistory(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("Git unavailable:", err)
	}
	git := func(t *testing.T, dir string, args ...string) {
		t.Helper()
		args = append([]string{"-C", dir, "-c", "user.name=MK test", "-c", "user.email=mk@example.test", "-c", "commit.gpgSign=false"}, args...)
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	overwrite := func(t *testing.T, path string) {
		t.Helper()
		if err := os.WriteFile(path, []byte("garbage\n"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name    string
		damage  func(t *testing.T, dir string)
		cleared bool
	}{
		{"repository removed", func(t *testing.T, dir string) {
			if err := os.RemoveAll(filepath.Join(dir, ".git")); err != nil {
				t.Fatal(err)
			}
		}, true},
		{"unborn branch", func(t *testing.T, dir string) { git(t, dir, "checkout", "--orphan", "empty") }, true},
		{"corrupt config", func(t *testing.T, dir string) { overwrite(t, filepath.Join(dir, ".git", "config")) }, false},
		{"corrupt HEAD", func(t *testing.T, dir string) { overwrite(t, filepath.Join(dir, ".git", "HEAD")) }, false},
		{"corrupt branch ref", func(t *testing.T, dir string) { overwrite(t, filepath.Join(dir, ".git", "refs", "heads", "work")) }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			git(t, dir, "init")
			git(t, dir, "symbolic-ref", "HEAD", "refs/heads/work")
			if err := os.WriteFile(filepath.Join(dir, "card.md"), []byte("card"), 0644); err != nil {
				t.Fatal(err)
			}
			git(t, dir, "add", "card.md")
			git(t, dir, "commit", "-m", "Add card")
			cache := NewCache(dir, t.Logf)
			if dates := fresh(t, cache); len(dates) != 1 {
				t.Fatalf("dates before the damage = %v", dates)
			}
			tc.damage(t, dir)
			want := 1
			if tc.cleared {
				want = 0
			}
			if dates := fresh(t, cache); len(dates) != want {
				t.Fatalf("dates = %v, want %d", dates, want)
			}
		})
	}
}

func TestCacheKeepsDatesAfterFatalLookup(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("Git unavailable:", err)
	}
	// A real exit status 128, as Git gives for a fatal error.
	_, fatal := runGit(context.Background(), filepath.Join(t.TempDir(), "missing"), "rev-parse", "HEAD")
	var exit *exec.ExitError
	if !errors.As(fatal, &exit) || exit.ExitCode() != 128 {
		t.Fatalf("error = %v, want exit status 128", fatal)
	}
	repo := &fakeRepo{head: "one"}
	cache := NewCache(t.TempDir(), t.Logf)
	cache.run = repo.run
	fresh(t, cache)
	cache.run = func(context.Context, string, ...string) ([]byte, error) { return nil, fatal }
	if dates := fresh(t, cache); dates["one.md"].IsZero() {
		t.Fatalf("dates after a fatal lookup = %v, want the last good ones", dates)
	}
}
