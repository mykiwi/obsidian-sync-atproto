// Test corpus for the three-way merge. `a` has the smaller id: where both
// sides insert at one place its lines come first, and in a conflict region the
// lines of `b` stay in the text.

export interface Case {
  id: string;
  what: string;
  base: string;
  a: string;
  b: string;
  clean: boolean;

  /**
   * Exact merged text. In a conflict, the text with the lines of `b` in the conflict regions.
   */
  text: string;

  /**
   * For .canvas: the merged text must parse as JSON.
   */
  json?: boolean;
}

const words = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `w${i}`);
const long = words(20000);
const longA = long.slice();
longA[10] = "CHANGED_BY_A";
const longB = long.slice();
longB[19990] = "CHANGED_BY_B";
const longAB = longA.slice();
longAB[19990] = "CHANGED_BY_B";
const longB2 = long.slice();
longB2[10] = "ALSO_CHANGED_BY_B";

const canvas = (nodes: string[], edges: string[]): string =>
  `{\n\t"nodes":[\n${nodes.map((n) => `\t\t${n}`).join(",\n")}\n\t],\n\t"edges":[\n${edges.map((e) => `\t\t${e}`).join(",\n")}\n\t]\n}`;
const n1 = `{"id":"n1","type":"text","text":"Hello","x":0,"y":0,"width":250,"height":60}`;
const n1moved = `{"id":"n1","type":"text","text":"Hello","x":-120,"y":40,"width":250,"height":60}`;
const n1text = `{"id":"n1","type":"text","text":"Hello world","x":0,"y":0,"width":250,"height":60}`;
const n1both = `{"id":"n1","type":"text","text":"Hello world","x":-120,"y":40,"width":250,"height":60}`;
const n2 = `{"id":"n2","type":"file","file":"Note.md","x":300,"y":0,"width":400,"height":400}`;
const n2file = `{"id":"n2","type":"file","file":"Other.md","x":300,"y":0,"width":400,"height":400}`;
const na = `{"id":"a1","type":"text","text":"From A","x":0,"y":200,"width":250,"height":60}`;
const nb = `{"id":"b1","type":"text","text":"From B","x":0,"y":400,"width":250,"height":60}`;
const e1 = `{"id":"e1","fromNode":"n1","fromSide":"right","toNode":"n2","toSide":"left"}`;

const template =
  "---\ntags: [daily]\n---\n# 2026-12-27\n\n## Tasks\n\n## Notes\n";

export const corpus: Case[] = [
  // --- Additions at the same place
  {
    id: "01-append-both",
    what: "Both append a different line at the end (daily note)",
    base: "# 2026-12-27\n\n- woke up\n",
    a: "# 2026-12-27\n\n- woke up\n- call from phone\n",
    b: "# 2026-12-27\n\n- woke up\n- note from laptop\n",
    clean: true,
    text: "# 2026-12-27\n\n- woke up\n- call from phone\n- note from laptop\n",
  },
  {
    id: "02-append-both-no-final-newline",
    what: "Both append, no final newline anywhere",
    base: "- one",
    a: "- one\n- A",
    b: "- one\n- B",
    clean: true,
    text: "- one\n- A\n- B",
  },
  {
    id: "03-append-one-adds-final-newline",
    what: "Both append, one side also adds the final newline",
    base: "- one",
    a: "- one\n- A\n",
    b: "- one\n- B",
    clean: true,
    text: "- one\n- A\n- B\n",
  },
  {
    id: "04-insert-same-position",
    what: "Both insert a different line at the same place in the middle",
    base: "# T\n\n## Tasks\n\n## Notes\n",
    a: "# T\n\n## Tasks\n- [ ] A\n\n## Notes\n",
    b: "# T\n\n## Tasks\n- [ ] B\n\n## Notes\n",
    clean: true,
    text: "# T\n\n## Tasks\n- [ ] A\n- [ ] B\n\n## Notes\n",
  },
  {
    id: "05-insert-top-both",
    what: "Both insert a different line at the very start",
    base: "body\n",
    a: "A top\nbody\n",
    b: "B top\nbody\n",
    clean: true,
    text: "A top\nB top\nbody\n",
  },
  {
    id: "06-insert-different-positions",
    what: "One inserts at the start, the other at the end",
    base: "one\ntwo\nthree\n",
    a: "zero\none\ntwo\nthree\n",
    b: "one\ntwo\nthree\nfour\n",
    clean: true,
    text: "zero\none\ntwo\nthree\nfour\n",
  },
  {
    id: "07-append-paragraphs",
    what: "Both append a paragraph after a blank line: each keeps its blank line",
    base: "Para one.\n",
    a: "Para one.\n\nPara A.\n",
    b: "Para one.\n\nPara B.\n",
    clean: true,
    text: "Para one.\n\nPara A.\n\nPara B.\n",
  },
  {
    id: "08-insert-same-line-plus-more",
    what: "Both add the same task, one adds a second task: the shared line is kept once",
    base: "# List\n",
    a: "# List\n- [ ] milk\n",
    b: "# List\n- [ ] milk\n- [ ] eggs\n",
    clean: true,
    text: "# List\n- [ ] milk\n- [ ] eggs\n",
  },
  {
    id: "09-edit-last-line-vs-append",
    what: "One edits the last line, the other appends after it",
    base: "- one\n- two\n",
    a: "- one\n- two (done)\n",
    b: "- one\n- two\n- three\n",
    clean: true,
    text: "- one\n- two (done)\n- three\n",
  },
  // --- Same line
  {
    id: "10-same-line-different-words",
    what: "Edits to different words of one line",
    base: "The quick brown fox jumps over the lazy dog.\n",
    a: "The quick red fox jumps over the lazy dog.\n",
    b: "The quick brown fox jumps over the sleepy dog.\n",
    clean: true,
    text: "The quick red fox jumps over the sleepy dog.\n",
  },
  {
    id: "11-same-line-same-word",
    what: "Both change the same word differently",
    base: "Meeting at 10:00\n",
    a: "Meeting at 11:00\n",
    b: "Meeting at 12:00\n",
    clean: false,
    text: "Meeting at 12:00\n",
  },
  {
    id: "12-same-line-insert-same-spot",
    what: "Both insert a different word at the same place in a line",
    base: "The cat sat.\n",
    a: "The black cat sat.\n",
    b: "The white cat sat.\n",
    clean: false,
    text: "The white cat sat.\n",
  },
  {
    id: "13-checkbox-vs-rename",
    what: "One checks a task, the other rewords it",
    base: "- [ ] write report\n",
    a: "- [x] write report\n",
    b: "- [ ] write the report\n",
    clean: true,
    text: "- [x] write the report\n",
  },
  {
    id: "14-heading-level-vs-title",
    what: "One changes the heading level, the other the title",
    base: "# Title\n",
    a: "## Title\n",
    b: "# Title updated\n",
    clean: true,
    text: "## Title updated\n",
  },
  {
    id: "15-table-row-two-cells",
    what: "Two cells of one table row",
    base: "| a | b | c |\n",
    a: "| A | b | c |\n",
    b: "| a | b | C |\n",
    clean: true,
    text: "| A | b | C |\n",
  },
  {
    id: "16-trim-trailing-space-vs-edit",
    what: "One removes trailing spaces, the other adds a word",
    base: "hello world  \n",
    a: "hello world\n",
    b: "hello brave world  \n",
    clean: true,
    text: "hello brave world\n",
  },
  {
    id: "17-both-rewrite-sentence",
    what: "Both rewrite the whole sentence",
    base: "The plan is simple.\n",
    a: "Something entirely different now.\n",
    b: "Another unrelated sentence here.\n",
    clean: false,
    text: "Another unrelated sentence here.\n",
  },
  // --- Different lines
  {
    id: "18-adjacent-lines",
    what: "Two tasks next to each other, one checked on each device",
    base: "- [ ] one\n- [ ] two\n- [ ] three\n",
    a: "- [x] one\n- [ ] two\n- [ ] three\n",
    b: "- [ ] one\n- [x] two\n- [ ] three\n",
    clean: true,
    text: "- [x] one\n- [x] two\n- [ ] three\n",
  },
  {
    id: "19-identical-lines-context",
    what: "Three identical lines, first changed on one side, last on the other",
    base: "- [ ] \n- [ ] \n- [ ] \n",
    a: "- [x] \n- [ ] \n- [ ] \n",
    b: "- [ ] \n- [ ] \n- [x] \n",
    clean: true,
    text: "- [x] \n- [ ] \n- [x] \n",
  },
  {
    id: "20a-identical-sides",
    what: "Both sides hold exactly the same new text",
    base: "alpha\nbeta\n",
    a: "alpha\nBETA\ngamma\n",
    b: "alpha\nBETA\ngamma\n",
    clean: true,
    text: "alpha\nBETA\ngamma\n",
  },
  {
    id: "20-same-edit-both",
    what: "Both make the same edit, one also appends",
    base: "alpha\nbeta\ngamma\n",
    a: "alpha\nBETA\ngamma\n",
    b: "alpha\nBETA\ngamma\ndelta\n",
    clean: true,
    text: "alpha\nBETA\ngamma\ndelta\n",
  },
  // --- Deletions
  {
    id: "21-delete-vs-edit-same-paragraph",
    what: "One deletes a paragraph, the other edits it",
    base: "Intro\n\nSecond paragraph here.\n\nEnd\n",
    a: "Intro\n\nEnd\n",
    b: "Intro\n\nSecond paragraph, edited here.\n\nEnd\n",
    clean: false,
    text: "Intro\n\nSecond paragraph, edited here.\n\nEnd\n",
  },
  {
    id: "22-delete-vs-edit-next-paragraph",
    what: "One deletes a paragraph, the other edits the next one",
    base: "Intro\n\nSecond paragraph here.\n\nEnd\n",
    a: "Intro\n\nEnd\n",
    b: "Intro\n\nSecond paragraph here.\n\nEnd, edited\n",
    clean: true,
    text: "Intro\n\nEnd, edited\n",
  },
  {
    id: "23-both-delete-same-and-edit-end-of-previous-line",
    what: "Both delete the same paragraph, one also adds words at the end of the line before it. FALSE CONFLICT, accepted: the word diff sees 'delete' against 'replace' on the same range (git merge-file 2.56.1 also reports a conflict)",
    base: "Intro\n\nSecond paragraph here.\n\nEnd\n",
    a: "Intro\n\nEnd\n",
    b: "Intro, hi\n\nEnd\n",
    clean: false,
    text: "Intro, hi\n\nEnd\n",
  },
  {
    id: "23b-both-delete-same-task-one-checks-previous",
    what: "Both delete the same task, one also checks the task before it",
    base: "- [ ] a\n- [ ] b\n- [ ] c\n",
    a: "- [ ] a\n- [ ] c\n",
    b: "- [x] a\n- [ ] c\n",
    clean: true,
    text: "- [x] a\n- [ ] c\n",
  },
  {
    id: "23c-both-delete-same-one-edits-far-line",
    what: "Both delete the same paragraph, one also edits a line that is not next to it",
    base: "Intro\n\nKeep\n\nSecond paragraph here.\n\nEnd\n",
    a: "Intro\n\nKeep\n\nEnd\n",
    b: "Intro, hi\n\nKeep\n\nEnd\n",
    clean: true,
    text: "Intro, hi\n\nKeep\n\nEnd\n",
  },
  {
    id: "24-one-side-empty-other-untouched",
    what: "One side empties the note, the other did not change it",
    base: "text\n",
    a: "",
    b: "text\n",
    clean: true,
    text: "",
  },
  {
    id: "25-one-side-empty-vs-edit",
    what: "One side empties the note, the other edits it",
    base: "one\ntwo\n",
    a: "",
    b: "one\ntwo edited\n",
    clean: false,
    text: "one\ntwo edited\n",
  },
  // --- Moves and reformatting
  {
    id: "26-move-block-vs-edit-elsewhere",
    what: "One moves a section, the other edits another section",
    base: "# A\na1\na2\n# B\nb1\nb2\n# C\nc1\n",
    a: "# A\na1\na2\n# C\nc1\n# B\nb1\nb2\n",
    b: "# A\na1 edited\na2\n# B\nb1\nb2\n# C\nc1\n",
    clean: true,
    text: "# A\na1 edited\na2\n# C\nc1\n# B\nb1\nb2\n",
  },
  {
    id: "27-move-block-vs-edit-in-the-block-that-stays",
    what: "Sections B and C swap; the other side edits B, which the diff sees as staying",
    base: "# A\na1\na2\n# B\nb1\nb2\n# C\nc1\n",
    a: "# A\na1\na2\n# C\nc1\n# B\nb1\nb2\n",
    b: "# A\na1\na2\n# B\nb1 edited\nb2\n# C\nc1\n",
    clean: true,
    text: "# A\na1\na2\n# C\nc1\n# B\nb1 edited\nb2\n",
  },
  {
    id: "28-move-block-vs-edit-in-the-moved-block",
    what: "Sections B and C swap; the other side edits C, which the diff sees as moved",
    base: "# A\na1\na2\n# B\nb1\nb2\n# C\nc1\n",
    a: "# A\na1\na2\n# C\nc1\n# B\nb1\nb2\n",
    b: "# A\na1\na2\n# B\nb1\nb2\n# C\nc1 edited\n",
    clean: false,
    text: "# A\na1\na2\n# C\nc1\n# B\nb1\nb2\n# C\nc1 edited\n",
  },
  {
    id: "29-reorder-list-vs-edit-other-item",
    what: "One reorders a list, the other edits an item that did not move",
    base: "- c\n- a\n- b\n",
    a: "- a\n- b\n- c\n",
    b: "- c\n- a\n- b!\n",
    clean: true,
    text: "- a\n- b!\n- c\n",
  },
  {
    id: "30-reorder-list-vs-edit-moved-item",
    what: "One reorders a list, the other edits the item that moved",
    base: "- c\n- a\n- b\n",
    a: "- a\n- b\n- c\n",
    b: "- c!\n- a\n- b\n",
    clean: false,
    text: "- c!\n- a\n- b\n- c\n",
  },
  {
    id: "31-reformat-bullets-vs-edit",
    what: "One changes every bullet from * to -, the other edits a word",
    base: "* apples\n* pears\n* plums\n",
    a: "- apples\n- pears\n- plums\n",
    b: "* apples\n* green pears\n* plums\n",
    clean: true,
    text: "- apples\n- green pears\n- plums\n",
  },
  {
    id: "32-rewrap-vs-edit",
    what: "One wraps a long line in two, the other edits a word",
    base: "The quick brown fox jumps over the lazy dog and runs away.\n",
    a: "The quick brown fox jumps over\nthe lazy dog and runs away.\n",
    b: "The quick brown fox jumps over the lazy cat and runs away.\n",
    clean: true,
    text: "The quick brown fox jumps over\nthe lazy cat and runs away.\n",
  },
  // --- Empty base
  {
    id: "33-base-empty-both-add",
    what: "Empty base, each side writes a different line",
    base: "",
    a: "- A\n",
    b: "- B\n",
    clean: true,
    text: "- A\n- B\n",
  },
  {
    id: "34-base-empty-same-template",
    what: "Empty base, both sides start from one template and add different lines",
    base: "",
    a: template.replace("## Tasks\n", "## Tasks\n- [ ] buy milk\n"),
    b: template + "Idea: merge by lines\n",
    clean: true,
    text:
      template.replace("## Tasks\n", "## Tasks\n- [ ] buy milk\n") +
      "Idea: merge by lines\n",
  },
  // --- Line endings
  {
    id: "35-crlf-everywhere",
    what: "CRLF in the three texts, two different lines edited",
    base: "one\r\ntwo\r\nthree\r\n",
    a: "ONE\r\ntwo\r\nthree\r\n",
    b: "one\r\ntwo\r\nTHREE\r\n",
    clean: true,
    text: "ONE\r\ntwo\r\nTHREE\r\n",
  },
  {
    id: "36-crlf-to-lf-vs-edit",
    what: "One converts CRLF to LF, the other edits a line",
    base: "one\r\ntwo\r\nthree\r\n",
    a: "one\ntwo\nthree\n",
    b: "one\r\ntwo\r\nTHREE\r\n",
    clean: true,
    text: "one\ntwo\nTHREE\n",
  },
  {
    id: "37-crlf-append-both",
    what: "CRLF note, one device appends with CRLF, the other with LF",
    base: "one\r\ntwo\r\n",
    a: "one\r\ntwo\r\nthree\r\n",
    b: "one\r\ntwo\r\nfour\n",
    clean: true,
    text: "one\r\ntwo\r\nthree\r\nfour\r\n",
  },
  {
    id: "38-mixed-eol",
    what: "Mixed endings (LF in majority): the merged text uses the majority one",
    base: "one\r\ntwo\nthree\n",
    a: "ONE\r\ntwo\nthree\n",
    b: "one\r\ntwo\nTHREE\n",
    clean: true,
    text: "ONE\ntwo\nTHREE\n",
  },
  // --- Unicode
  {
    id: "39-emoji",
    what: "An emoji (surrogate pair) changed on one side, a word on the other",
    base: "Status: 👍 ok\n",
    a: "Status: 👎 ok\n",
    b: "Status: 👍 okay\n",
    clean: true,
    text: "Status: 👎 okay\n",
  },
  {
    id: "40-emoji-zwj",
    what: "A ZWJ emoji sequence grows on one side, a word is added on the other",
    base: "Team: 👨‍👩‍👧 here\n",
    a: "Team: 👨‍👩‍👧‍👦 here\n",
    b: "Team: 👨‍👩‍👧 here now\n",
    clean: true,
    text: "Team: 👨‍👩‍👧‍👦 here now\n",
  },
  {
    id: "41-combining-marks",
    what: "Decomposed accents (combining marks) in two words of one line",
    base: "cafe\u0301 creme\n",
    a: "cafe\u0301 cre\u0300me\n",
    b: "Cafe\u0301 creme\n",
    clean: true,
    text: "Cafe\u0301 cre\u0300me\n",
  },
  {
    id: "42-cjk",
    what: "Chinese sentence without spaces, one character added at two places",
    base: "我喜欢猫。\n",
    a: "我喜欢黑猫。\n",
    b: "我很喜欢猫。\n",
    clean: true,
    text: "我很喜欢黑猫。\n",
  },
  // --- Frontmatter
  {
    id: "43-frontmatter-different-keys",
    what: "Two different frontmatter keys",
    base: "---\ntitle: Note\ntags: [a]\nstatus: draft\n---\nBody\n",
    a: "---\ntitle: Note v2\ntags: [a]\nstatus: draft\n---\nBody\n",
    b: "---\ntitle: Note\ntags: [a]\nstatus: done\n---\nBody\n",
    clean: true,
    text: "---\ntitle: Note v2\ntags: [a]\nstatus: done\n---\nBody\n",
  },
  {
    id: "44-frontmatter-same-key",
    what: "Both change the same key (a date kept by a plugin), and both append to the body",
    base: "---\nmodified: 2026-12-26T10:00\n---\nBody\n",
    a: "---\nmodified: 2026-12-27T08:15\n---\nBody\nA line\n",
    b: "---\nmodified: 2026-12-27T09:40\n---\nBody\nB line\n",
    clean: false,
    text: "---\nmodified: 2026-12-27T09:40\n---\nBody\nA line\nB line\n",
  },
  {
    id: "45-frontmatter-add-different-keys",
    what: "Each side adds a different key at the same place",
    base: "---\ntitle: Note\n---\nBody\n",
    a: "---\ntitle: Note\nauthor: Ann\n---\nBody\n",
    b: "---\ntitle: Note\nstatus: done\n---\nBody\n",
    clean: true,
    text: "---\ntitle: Note\nauthor: Ann\nstatus: done\n---\nBody\n",
  },
  {
    id: "46-frontmatter-add-same-key",
    what: "Each side adds the same key with another value: no duplicate key in the result",
    base: "---\ntitle: Note\n---\nBody\n",
    a: "---\ntitle: Note\nstatus: draft\n---\nBody\n",
    b: "---\ntitle: Note\nstatus: done\n---\nBody\n",
    clean: false,
    text: "---\ntitle: Note\nstatus: done\n---\nBody\n",
  },
  {
    id: "47-frontmatter-tags-block-list",
    what: "Each side adds a tag to a YAML block list",
    base: "---\ntags:\n  - a\n---\nBody\n",
    a: "---\ntags:\n  - a\n  - b\n---\nBody\n",
    b: "---\ntags:\n  - a\n  - c\n---\nBody\n",
    clean: true,
    text: "---\ntags:\n  - a\n  - b\n  - c\n---\nBody\n",
  },
  {
    id: "48-frontmatter-tags-flow-list",
    what: "Each side adds a tag to a YAML flow list, on one line",
    base: "---\ntags: [a]\n---\nBody\n",
    a: "---\ntags: [a, b]\n---\nBody\n",
    b: "---\ntags: [a, c]\n---\nBody\n",
    clean: false,
    text: "---\ntags: [a, c]\n---\nBody\n",
  },
  // --- Very long lines
  {
    id: "49-long-line-two-ends",
    what: "One line of 20 000 words (129 kB), a word changed near each end",
    base: long.join(" ") + "\n",
    a: longA.join(" ") + "\n",
    b: longB.join(" ") + "\n",
    clean: true,
    text: longAB.join(" ") + "\n",
  },
  {
    id: "50-long-line-same-word",
    what: "One line of 20 000 words, the same word changed on both sides",
    base: long.join(" ") + "\n",
    a: longA.join(" ") + "\n",
    b: longB2.join(" ") + "\n",
    clean: false,
    text: longB2.join(" ") + "\n",
  },
  // --- Canvas (JSON, one node per line, no final newline)
  {
    id: "51-canvas-move-vs-text",
    what: "Canvas: one moves a node, the other edits its text",
    base: canvas([n1, n2], [e1]),
    a: canvas([n1moved, n2], [e1]),
    b: canvas([n1text, n2], [e1]),
    clean: true,
    text: canvas([n1both, n2], [e1]),
    json: true,
  },
  {
    id: "52-canvas-add-node-vs-edit-last-node",
    what: "Canvas: one adds a node at the end, the other edits the last node",
    base: canvas([n1, n2], [e1]),
    a: canvas([n1, n2, na], [e1]),
    b: canvas([n1, n2file], [e1]),
    clean: true,
    text: canvas([n1, n2file, na], [e1]),
    json: true,
  },
  {
    id: "53-canvas-both-add-node",
    what: "Canvas: each side adds a node at the end (a text merge cannot place the comma)",
    base: canvas([n1, n2], [e1]),
    a: canvas([n1, n2, na], [e1]),
    b: canvas([n1, n2, nb], [e1]),
    clean: false,
    text: canvas([n1, n2, nb], [e1]),
    json: true,
  },
];
