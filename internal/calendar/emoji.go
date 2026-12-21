package calendar

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// Keyword emoji give events a recognisable marker when neither the title nor
// the calendar sets one. First match wins, so specific patterns come first.
var keywordEmoji = []struct {
	re    *regexp.Regexp
	emoji string
}{
	{regexp.MustCompile(`(?i)\b(birthday|bday|anniversary)\b`), "🎂"},
	{regexp.MustCompile(`(?i)\b(flight|airport|boarding)\b`), "✈️"},
	{regexp.MustCompile(`(?i)\b(holiday|vacation|leave|ooo|out of office|pto)\b`), "🌴"},
	{regexp.MustCompile(`(?i)\b(interview|hiring|candidate)\b`), "💼"},
	{regexp.MustCompile(`(?i)\b(1:1|1-1|one[- ]on[- ]one|1 on 1)\b|1:1`), "👥"},
	{regexp.MustCompile(`(?i)\b(stand-?up|scrum|daily sync|huddle)\b`), "🗣️"},
	{regexp.MustCompile(`(?i)\b(retro|retrospective)\b`), "🔁"},
	{regexp.MustCompile(`(?i)\b(planning|roadmap|grooming|refinement)\b`), "🗂️"},
	{regexp.MustCompile(`(?i)\b(review|demo|walkthrough)\b`), "🔍"},
	{regexp.MustCompile(`(?i)\b(release|deploy|launch|freeze)\b`), "🚀"},
	{regexp.MustCompile(`(?i)\b(incident|outage|escalation|on-?call)\b`), "🚨"},
	{regexp.MustCompile(`(?i)\b(training|workshop|webinar|course|learning)\b`), "🎓"},
	{regexp.MustCompile(`(?i)\b(lunch|dinner|breakfast|brunch)\b`), "🍽️"},
	{regexp.MustCompile(`(?i)\b(coffee|tea)\b`), "☕"},
	{regexp.MustCompile(`(?i)\b(gym|workout|run|yoga|swim|walk)\b`), "🏋️"},
	{regexp.MustCompile(`(?i)\b(doctor|dentist|hospital|clinic|checkup|therapy)\b`), "🩺"},
	{regexp.MustCompile(`(?i)\b(focus|deep work|heads-?down)\b`), "🎯"},
	{regexp.MustCompile(`(?i)\b(call|phone)\b`), "📞"},
}

// KeywordEmoji suggests an emoji for a title, or "".
func KeywordEmoji(title string) string {
	for _, k := range keywordEmoji {
		if k.re.MatchString(title) {
			return k.emoji
		}
	}
	return ""
}

// LeadingEmoji splits an emoji prefix off a title ("🎂 Mom" -> "🎂", "Mom").
func LeadingEmoji(title string) (emoji, rest string) {
	i := 0
	for i < len(title) {
		r, size := utf8.DecodeRuneInString(title[i:])
		if !isEmojiRune(r) && !(i > 0 && (r == 0xFE0F || r == 0x200D || (r >= 0x1F3FB && r <= 0x1F3FF))) {
			break
		}
		i += size
	}
	if i == 0 {
		return "", title
	}
	return title[:i], strings.TrimSpace(title[i:])
}

func isEmojiRune(r rune) bool {
	return (r >= 0x1F300 && r <= 0x1FAFF) || (r >= 0x2600 && r <= 0x27BF) ||
		(r >= 0x1F000 && r <= 0x1F2FF) || r == 0x2B50 || r == 0x2B55 || r == 0x231A || r == 0x231B || r == 0x23F0
}
