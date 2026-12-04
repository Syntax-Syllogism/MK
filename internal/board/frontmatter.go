package board

import (
	"fmt"
	"strings"

	"gopkg.in/yaml.v3"
)

const utf8BOM = "\ufeff"

type frontmatter struct {
	opening, yaml, closing, body string
}

// Split only on delimiter lines at column zero, retaining the original bytes
// around the YAML so metadata updates can preserve the body and line endings.
func splitFrontmatter(text string) (frontmatter, bool) {
	start, _, _ := strings.Cut(text, "\n")
	if strings.TrimSuffix(strings.TrimPrefix(start, utf8BOM), "\r") != "---" || len(start) == len(text) {
		return frontmatter{}, false
	}
	yamlStart := len(start) + 1
	for pos := yamlStart; pos < len(text); {
		line, _, newline := strings.Cut(text[pos:], "\n")
		end := pos + len(line)
		if newline {
			end++
		}
		if strings.TrimSuffix(line, "\r") == "---" {
			return frontmatter{text[:yamlStart], text[yamlStart:pos], text[pos:end], text[end:]}, true
		}
		pos = end
	}
	return frontmatter{}, false
}

func hasConflict(text string) bool {
	return strings.Contains(text, "<<<<<<<")
}

func updatedTaskText(existing string, req UpdateRequest) (string, error) {
	parts, found := splitFrontmatter(existing)
	if !found {
		bom := existing[:len(existing)-len(strings.TrimPrefix(existing, utf8BOM))]
		if req.Status == "" && req.Order == nil && req.Tags == nil {
			if req.Content != nil {
				return bom + *req.Content, nil
			}
			return existing, nil
		}
		parts = frontmatter{opening: bom + "---\n", closing: "---\n", body: strings.TrimPrefix(existing, utf8BOM)}
	}

	doc, err := frontmatterMapping(parts.yaml)
	if err != nil {
		return "", err
	}
	changed := false
	for _, key := range req.Unset {
		for i := 0; i < len(doc.Content); i += 2 {
			if doc.Content[i].Value == key {
				doc.Content = append(doc.Content[:i], doc.Content[i+2:]...)
				changed = true
				break
			}
		}
	}
	for _, field := range []struct {
		key   string
		value any
		set   bool
	}{
		{"status", req.Status, req.Status != ""},
		{"order", req.Order, req.Order != nil},
		{"tags", req.Tags, req.Tags != nil},
	} {
		if field.set {
			if err := setYAMLField(doc, field.key, field.value); err != nil {
				return "", err
			}
			changed = true
		}
	}
	lineEnding := "\n"
	if strings.HasSuffix(parts.opening, "\r\n") {
		lineEnding = "\r\n"
	}
	if changed {
		data, err := yaml.Marshal(doc)
		if err != nil {
			return "", fmt.Errorf("encode frontmatter: %w", err)
		}
		// Deleting a YAML anchor can leave aliases dangling.
		var check yaml.Node
		if err := yaml.Unmarshal(data, &check); err != nil {
			return "", fmt.Errorf("%w: %v", ErrInvalidFrontmatter, err)
		}
		parts.yaml = strings.ReplaceAll(string(data), "\n", lineEnding)
	}
	if req.Content != nil {
		parts.body = strings.ReplaceAll(strings.ReplaceAll(*req.Content, "\r\n", "\n"), "\n", lineEnding)
		if parts.body != "" && !strings.HasSuffix(parts.closing, "\n") {
			parts.closing += lineEnding
		}
	}
	return parts.opening + parts.yaml + parts.closing + parts.body, nil
}

func frontmatterMapping(source string) (*yaml.Node, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(strings.ReplaceAll(source, "\r\n", "\n")), &doc); err != nil {
		return nil, ErrInvalidFrontmatter
	}
	if len(doc.Content) == 0 {
		return &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map", HeadComment: strings.TrimSpace(source)}, nil
	}
	root := doc.Content[0]
	if root.Kind == yaml.ScalarNode && root.Tag == "!!null" {
		return &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map", HeadComment: root.HeadComment, FootComment: root.FootComment}, nil
	}
	if root.Kind != yaml.MappingNode {
		return nil, ErrInvalidFrontmatter
	}
	// Reject duplicate keys before an update can leave ambiguous metadata.
	seen := make(map[string]bool)
	for i := 0; i < len(root.Content); i += 2 {
		key := root.Content[i]
		if key.Kind != yaml.ScalarNode || seen[key.Value] {
			return nil, ErrInvalidFrontmatter
		}
		seen[key.Value] = true
	}
	return root, nil
}

func setYAMLField(root *yaml.Node, key string, value any) error {
	var replacement yaml.Node
	if err := replacement.Encode(value); err != nil {
		return fmt.Errorf("encode %s: %w", key, err)
	}
	for i := 0; i < len(root.Content); i += 2 {
		if root.Content[i].Value != key {
			continue
		}
		old := root.Content[i+1]
		if old.Kind == replacement.Kind && old.Tag == replacement.Tag {
			replacement.Style = old.Style
		}
		replacement.HeadComment = old.HeadComment
		replacement.LineComment = old.LineComment
		replacement.FootComment = old.FootComment
		replacement.Anchor = old.Anchor
		if old.Kind == yaml.SequenceNode && replacement.Kind == yaml.SequenceNode {
			items := make(map[string][]*yaml.Node, len(old.Content))
			for _, item := range old.Content {
				if item.Kind == yaml.ScalarNode && item.Tag == "!!str" {
					items[item.Value] = append(items[item.Value], item)
				}
			}
			for index, item := range replacement.Content {
				if matches := items[item.Value]; len(matches) > 0 {
					replacement.Content[index] = matches[0]
					items[item.Value] = matches[1:]
				}
			}
		}
		*old = replacement
		return nil
	}
	root.Content = append(root.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, &replacement)
	return nil
}
