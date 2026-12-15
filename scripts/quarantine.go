//go:build ignore

package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"regexp"
	"strings"
)

func main() {
	mode := flag.String("mode", "", "test selection mode (skip or only)")
	flag.Parse()
	if (*mode != "skip" && *mode != "only") || flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}

	pattern, err := quarantinePattern()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if pattern != "" {
		fmt.Println(pattern)
	} else if *mode == "only" {
		fmt.Println("^$")
	}
}

func quarantinePattern() (string, error) {
	const path = ".ss-bot/quarantine.json"
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}

	var quarantine struct {
		Tests []struct {
			Adapter string `json:"adapter"`
			Name    string `json:"name"`
		} `json:"tests"`
	}
	if err := json.Unmarshal(data, &quarantine); err != nil {
		return "", fmt.Errorf("decode %s: %w", path, err)
	}

	var names []string
	for _, test := range quarantine.Tests {
		if test.Adapter == "go" {
			names = append(names, regexp.QuoteMeta(test.Name))
		}
	}
	if len(names) == 0 {
		return "", nil
	}
	return "^(" + strings.Join(names, "|") + ")$", nil
}
