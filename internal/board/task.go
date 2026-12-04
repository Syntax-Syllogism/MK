package board

import (
	"crypto/sha256"
	"math"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

type Task struct {
	Hash      [32]byte `json:"-" yaml:"-"`
	File      string   `json:"file"`
	Status    string   `yaml:"status" json:"status"`
	Project   string   `yaml:"project" json:"project"`
	Epic      string   `yaml:"epic" json:"epic"`
	Order     *float64 `yaml:"order,omitempty" json:"order,omitempty"`
	Tags      []string `yaml:"tags" json:"tags"`
	DependsOn []string `yaml:"depends_on" json:"dependsOn,omitempty"`
	Title     string   `json:"title"`
	Heading   string   `yaml:"-" json:"heading,omitempty"`
	Content   string   `json:"content"`
	// RawBody preserves the original body for the web editor.
	RawBody string `json:"-" yaml:"-"`
	// ParseError leaves the original body available when typed YAML cannot be read.
	ParseError string `json:"parseError,omitempty"`
}

const (
	StatusConflict = "CONFLICT"
	StatusOther    = "OTHER"
	NoEpic         = "NO EPIC"
)

func ParseTask(path string) (Task, error) {
	content, err := readRegularFile(path)
	if err != nil {
		return Task{}, err
	}

	return parseTask(path, content), nil
}

func parseTask(path string, content []byte) Task {
	file := filepath.Base(path)
	text := string(content)
	task := Task{
		Hash:  sha256.Sum256(content),
		File:  file,
		Title: strings.TrimSuffix(file, ".md"),
	}

	// Check for Git conflict markers
	if hasConflict(text) {
		task.Status = StatusConflict
		task.Content = text
		task.RawBody = task.Content
		return task
	}

	parts, ok := splitFrontmatter(text)
	task.RawBody = strings.TrimPrefix(text, utf8BOM)
	if ok {
		task.RawBody = parts.body
	}
	task.Content = strings.TrimSpace(task.RawBody)
	task.Heading = firstHeading(task.Content)
	if ok {
		var fm Task
		if err := yaml.Unmarshal([]byte(parts.yaml), &fm); err != nil ||
			(fm.Order != nil && (math.IsNaN(*fm.Order) || math.IsInf(*fm.Order, 0))) {
			// Keep malformed tasks in OTHER with their real body and a diagnostic.
			if err != nil {
				task.ParseError = err.Error()
			} else {
				task.ParseError = "order must be a finite number"
			}
			return task
		}
		task.Status = fm.Status
		task.Project = fm.Project
		task.Epic = fm.Epic
		task.Order = fm.Order
		task.Tags = fm.Tags
		task.DependsOn = fm.DependsOn
	}
	return task
}

func firstHeading(body string) string {
	var fence byte
	fenceLength := 0
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimRight(line, "\r")
		trimmed := strings.TrimLeft(line, " ")
		if len(trimmed) > 0 && (trimmed[0] == '`' || trimmed[0] == '~') {
			marker := trimmed[0]
			length := len(trimmed) - len(strings.TrimLeft(trimmed, string(marker)))
			if length >= 3 {
				if fence == 0 {
					fence, fenceLength = marker, length
				} else if marker == fence && length >= fenceLength && strings.TrimSpace(trimmed[length:]) == "" {
					fence, fenceLength = 0, 0
				}
				continue
			}
		}
		if fence != 0 || !strings.HasPrefix(line, "# ") {
			continue
		}
		heading := strings.TrimSpace(line[2:])
		withoutHashes := strings.TrimRight(heading, "#")
		if withoutHashes != heading && (withoutHashes == "" || strings.HasSuffix(withoutHashes, " ") || strings.HasSuffix(withoutHashes, "\t")) {
			heading = strings.TrimSpace(withoutHashes)
		}
		if heading != "" {
			return heading
		}
	}
	return ""
}

// FrontmatterKeys returns raw top-level YAML nodes, distinguishing missing keys
// from explicit empty values. Its delimiter rules match ParseTask.
func FrontmatterKeys(path string) (map[string]yaml.Node, error) {
	data, err := readRegularFile(path)
	if err != nil {
		return nil, err
	}
	result := map[string]yaml.Node{}
	parts, ok := splitFrontmatter(string(data))
	if !ok {
		return result, nil
	}
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(parts.yaml), &doc); err != nil {
		return nil, err
	}
	if len(doc.Content) == 0 {
		return result, nil
	}
	root := doc.Content[0]
	if root.Kind != yaml.MappingNode {
		return nil, ErrInvalidFrontmatter
	}
	for i := 0; i < len(root.Content); i += 2 {
		result[root.Content[i].Value] = *root.Content[i+1]
	}
	return result, nil
}
