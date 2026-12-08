package geminiweb

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	cardContentRE = regexp.MustCompile(`^\s*https?://googleusercontent\.com/card_content/[\w-]+`)
	artifactURLRE = regexp.MustCompile(`[ \t]*https?://googleusercontent\.com/[\w-]+/[\w-]+(?:\?[^\s]*)?[ \t]*\n*`)
	multiNewlineRE = regexp.MustCompile(`\n{3,}`)
	blankLineRE    = regexp.MustCompile(`\r?\n\s*\r?\n`)
	apologyRE      = regexp.MustCompile(`(?i)encountering an error|encountered an error|having a hard time fulfilling|something went wrong[.,]? please try your request again|作为(?:一个)?语言模型|只是一个(?:文本|语言)\s*AI|(?:无法|没法)提供这(?:方面|类)的帮助`)
	flaggedWordRE = regexp.MustCompile(`【([^】]{1,40})】`)
	bardErrorInfoRE = regexp.MustCompile(`BardErrorInfo[^\[]*\[(\d+)[^"]*"([^"]+)"`)
)

// FrameScanner incrementally extracts top-level balanced JSON arrays from
// Gemini-Web's StreamGenerate response stream (ignoring unreliable length prefixes).
type FrameScanner struct {
	buf      strings.Builder
	depth    int
	inString bool
	escaped  bool
	active   bool
}

// Push feeds a text chunk and returns all complete parsed JSON array frames.
func (s *FrameScanner) Push(chunk string) [][]any {
	var frames [][]any
	for i := 0; i < len(chunk); i++ {
		c := chunk[i]
		if !s.active {
			if c == '[' {
				s.active = true
				s.depth = 1
				s.inString = false
				s.escaped = false
				s.buf.Reset()
				s.buf.WriteByte(c)
			}
			continue
		}

		s.buf.WriteByte(c)
		if s.inString {
			if s.escaped {
				s.escaped = false
				continue
			}
			if c == '\\' {
				s.escaped = true
			} else if c == '"' {
				s.inString = false
			}
			continue
		}

		switch c {
		case '"':
			s.inString = true
		case '[':
			s.depth++
		case ']':
			s.depth--
			if s.depth == 0 {
				raw := s.buf.String()
				s.buf.Reset()
				s.active = false
				var frame []any
				if err := json.Unmarshal([]byte(raw), &frame); err == nil {
					frames = append(frames, frame)
				}
			}
		}
	}
	return frames
}

// StepsOf extracts deduplicated thinking step titles from a candidate array.
func StepsOf(cand []any) string {
	if len(cand) <= 37 {
		return ""
	}
	slot37, ok := cand[37].([]any)
	if !ok || len(slot37) <= 1 {
		return ""
	}
	stepsArr, ok := slot37[1].([]any)
	if !ok || len(stepsArr) == 0 {
		return ""
	}
	seen := make(map[string]struct{}, len(stepsArr))
	out := make([]string, 0, len(stepsArr))
	for _, item := range stepsArr {
		tuple, ok := item.([]any)
		if !ok || len(tuple) == 0 {
			continue
		}
		raw, ok := tuple[0].(string)
		if !ok {
			continue
		}
		for _, part := range blankLineRE.Split(raw, -1) {
			title := strings.TrimSpace(part)
			if title == "" {
				continue
			}
			if _, dup := seen[title]; dup {
				continue
			}
			seen[title] = struct{}{}
			out = append(out, title)
		}
	}
	return strings.Join(out, "\n\n")
}

// AnswerOf extracts cleaned answer text from a candidate array.
func AnswerOf(cand []any) string {
	if len(cand) <= 1 {
		return ""
	}
	parts, ok := cand[1].([]any)
	if !ok || len(parts) == 0 {
		return ""
	}
	raw, ok := parts[0].(string)
	if !ok {
		return ""
	}
	if cardContentRE.MatchString(raw) && len(cand) > 22 {
		if alt, ok := cand[22].([]any); ok && len(alt) > 0 {
			if s, ok := alt[0].(string); ok && s != "" {
				raw = s
			}
		}
	}
	cleaned := artifactURLRE.ReplaceAllString(raw, "")
	cleaned = multiNewlineRE.ReplaceAllString(cleaned, "\n\n")
	return cleaned
}

// IsApology reports whether text looks like Gemini-Web's transient canned apology.
func IsApology(text string) bool {
	if utf8.RuneCountInString(text) > 300 {
		return false
	}
	return apologyRE.MatchString(text)
}

// ExtractFlaggedWords extracts words enclosed in 【...】 from a content refusal body.
func ExtractFlaggedWords(body string) []string {
	matches := flaggedWordRE.FindAllStringSubmatch(body, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		w := strings.TrimSpace(m[1])
		if w == "" {
			continue
		}
		if _, ok := seen[w]; ok {
			continue
		}
		seen[w] = struct{}{}
		out = append(out, w)
	}
	return out
}

// MaskWords inserts zero-width spaces between runes of each flagged word.
func MaskWords(text string, words []string) string {
	for _, w := range words {
		runes := []rune(w)
		if len(runes) < 2 {
			continue
		}
		var b strings.Builder
		for i, r := range runes {
			if i > 0 {
				b.WriteRune('\u200b')
			}
			b.WriteRune(r)
		}
		text = strings.ReplaceAll(text, w, b.String())
	}
	return text
}
