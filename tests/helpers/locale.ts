// Import it first: the frames a test compares are drawn as in a UTF-8 terminal, wherever the tests run (an empty LANG or
// TERM=linux draws `*` for `⏺`).
process.env['LC_ALL'] = 'C.UTF-8';
process.env['TERM'] = 'xterm-256color';
