// Package quotes provides a small built-in collection of quotes.
package quotes

import "math/rand/v2"

type Quote struct {
	Text   string `json:"text"`
	Author string `json:"author"`
}

// Random returns a random quote different from prev (when possible).
func Random(prev Quote) Quote {
	for {
		q := all[rand.IntN(len(all))]
		if q != prev || len(all) == 1 {
			return q
		}
	}
}

var all = []Quote{
	{"The secret of getting ahead is getting started.", "Mark Twain"},
	{"It does not matter how slowly you go as long as you do not stop.", "Confucius"},
	{"Almost everything will work again if you unplug it for a few minutes, including you.", "Anne Lamott"},
	{"Simplicity is prerequisite for reliability.", "Edsger W. Dijkstra"},
	{"Rest is not idleness.", "John Lubbock"},
	{"You can't use up creativity. The more you use, the more you have.", "Maya Angelou"},
	{"Make it work, make it right, make it fast.", "Kent Beck"},
	{"Done is better than perfect.", "Sheryl Sandberg"},
	{"The best way out is always through.", "Robert Frost"},
	{"What we fear doing most is usually what we most need to do.", "Tim Ferriss"},
	{"Take care of your body. It's the only place you have to live.", "Jim Rohn"},
	{"Focus is a matter of deciding what things you're not going to do.", "John Carmack"},
	{"Act as if what you do makes a difference. It does.", "William James"},
	{"Small deeds done are better than great deeds planned.", "Peter Marshall"},
	{"The mind is everything. What you think you become.", "Buddha"},
	{"Programs must be written for people to read, and only incidentally for machines to execute.", "Harold Abelson"},
	{"Well done is better than well said.", "Benjamin Franklin"},
	{"Quality is not an act, it is a habit.", "Aristotle"},
	{"Energy and persistence conquer all things.", "Benjamin Franklin"},
	{"The way to get started is to quit talking and begin doing.", "Walt Disney"},
	{"Slow is smooth, and smooth is fast.", "Navy SEAL saying"},
	{"Don't watch the clock; do what it does. Keep going.", "Sam Levenson"},
	{"An unexamined life is not worth living.", "Socrates"},
	{"Happiness is not something ready made. It comes from your own actions.", "Dalai Lama"},
	{"In the middle of difficulty lies opportunity.", "Albert Einstein"},
	{"First, solve the problem. Then, write the code.", "John Johnson"},
	{"You don't have to see the whole staircase, just take the first step.", "Martin Luther King Jr."},
	{"Breathe. You're going to be okay.", "Unknown"},
	{"Talk is cheap. Show me the code.", "Linus Torvalds"},
	{"The only way to do great work is to love what you do.", "Steve Jobs"},
	{"Discipline is choosing between what you want now and what you want most.", "Abraham Lincoln (attributed)"},
	{"A year from now you may wish you had started today.", "Karen Lamb"},
	{"Your calm mind is the ultimate weapon against your challenges.", "Bryant McGill"},
	{"Do what you can, with what you have, where you are.", "Theodore Roosevelt"},
	{"Perfection is achieved not when there is nothing more to add, but when there is nothing left to take away.", "Antoine de Saint-Exupéry"},
	{"Motivation gets you going, but discipline keeps you growing.", "John C. Maxwell"},
	{"Doubt kills more dreams than failure ever will.", "Suzy Kassem"},
	{"Sometimes the most productive thing you can do is relax.", "Mark Black"},
	{"Every accomplishment starts with the decision to try.", "John F. Kennedy"},
	{"Be kind, for everyone you meet is fighting a harder battle.", "Ian Maclaren"},
	{"The present moment is filled with joy and happiness. If you are attentive, you will see it.", "Thich Nhat Hanh"},
	{"Courage doesn't always roar.", "Mary Anne Radmacher"},
	{"Deleted code is debugged code.", "Jeff Sickel"},
	{"Hydrate, stretch, and keep shipping.", "Your future self"},
	{"What you do today can improve all your tomorrows.", "Ralph Marston"},
}
