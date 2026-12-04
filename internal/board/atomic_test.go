package board

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestWriteFileAtomicPreservesModeAndReplacesBytes(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "card.md")
	if err := writeFileAtomic(path, []byte("first"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(path, []byte("second"), 0644); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "second" {
		t.Fatalf("read: %q, %v", got, err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatalf("mode = %o, want 0600", info.Mode().Perm())
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
		t.Fatalf("temporary files remain: %v, %v", files, err)
	}
}

func TestWriteFileAtomicRejectsSymlinks(t *testing.T) {
	s := testStore(t)
	target := filepath.Join(t.TempDir(), "target.md")
	if err := os.WriteFile(target, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(s.Dir(), "link.md")
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := writeFileAtomic(link, []byte("edited"), 0644); !errors.Is(err, ErrInvalidFile) {
		t.Fatalf("atomic write error = %v", err)
	}
	if err := s.Apply(UpdateRequest{File: "link.md", Status: "DONE"}); !errors.Is(err, ErrInvalidFile) {
		t.Fatalf("apply error = %v", err)
	}
	if err := s.Scan(); err != nil || len(s.Snapshot().Tasks) != 0 {
		t.Fatalf("scan followed link: %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil || string(got) != "original" {
		t.Fatalf("target changed: %q, %v", got, err)
	}
}
