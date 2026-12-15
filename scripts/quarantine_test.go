package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestQuarantineCommand(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "quarantine.exe")
	if output, err := exec.Command("go", "build", "-o", binary, "quarantine.go").CombinedOutput(); err != nil {
		t.Fatalf("build quarantine command: %v\n%s", err, output)
	}

	cases := []struct {
		name string
		file string
		skip string
		only string
	}{
		{name: "missing file", only: "^$\n"},
		{name: "empty list", file: `{"version":1,"tests":[]}`, only: "^$\n"},
		{name: "other adapters", file: `{"version":1,"tests":[{"adapter":"node","name":"TestOther"}]}`, only: "^$\n"},
		{
			name: "Go entries with regex metacharacters",
			file: `{"version":1,"tests":[
				{"adapter":"go","pkg":"example.org/a","name":"TestA"},
				{"adapter":"node","name":"TestOther"},
				{"adapter":"go","pkg":"example.org/b","name":"TestB.+(case)"}
			]}`,
			skip: `^(TestA|TestB\.\+\(case\))$` + "\n",
			only: `^(TestA|TestB\.\+\(case\))$` + "\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if tc.file != "" {
				writeQuarantineFile(t, dir, tc.file)
			}
			for _, mode := range []struct{ name, want string }{{"skip", tc.skip}, {"only", tc.only}} {
				cmd := exec.Command(binary, "-mode", mode.name)
				cmd.Dir = dir
				output, err := cmd.CombinedOutput()
				if err != nil || string(output) != mode.want {
					t.Errorf("-mode %s returned %q, %v; want %q and success", mode.name, output, err, mode.want)
				}
			}
		})
	}

	t.Run("malformed file", func(t *testing.T) {
		dir := t.TempDir()
		writeQuarantineFile(t, dir, `{`)
		cmd := exec.Command(binary, "-mode", "skip")
		cmd.Dir = dir
		output, err := cmd.CombinedOutput()
		if err == nil || !strings.Contains(string(output), "decode .ss-bot/quarantine.json") {
			t.Errorf("malformed file returned %q, %v; want a decoding error", output, err)
		}
	})
}

func writeQuarantineFile(t *testing.T, dir, contents string) {
	t.Helper()
	botDir := filepath.Join(dir, ".ss-bot")
	if err := os.Mkdir(botDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(botDir, "quarantine.json"), []byte(contents), 0o644); err != nil {
		t.Fatal(err)
	}
}
