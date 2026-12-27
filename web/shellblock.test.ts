import { test } from "node:test";
import assert from "node:assert/strict";
import { commandOf, langOf, shellTokens } from "./shellblock.ts";

test("langOf reads marked's class", () => {
  assert.equal(langOf("language-bash"), "bash");
  assert.equal(langOf("hljs language-Shell"), "shell");
  assert.equal(langOf(""), "");
});

test("commandOf drops prompts and console output", () => {
  assert.equal(commandOf("npm test\n", "bash"), "npm test");
  assert.equal(commandOf("$ ls -la\nfile.txt\n$ pwd\n/home", "console"), "ls -la\npwd");
  assert.equal(commandOf("$ git status", "bash"), "git status");
  assert.equal(commandOf("only output", "console"), "only output");
});

test("commandOf keeps a prompted command's continuation lines and heredoc", () => {
  assert.equal(commandOf("$ docker run --rm \\\n    -p 8080:80 \\\n    nginx\n", "console"), "docker run --rm \\\n    -p 8080:80 \\\n    nginx");
  assert.equal(commandOf("$ curl -s https://example.com \\\n  -H 'a: b'\n{\"ok\":true}", "console"), "curl -s https://example.com \\\n  -H 'a: b'");
  assert.equal(commandOf("$ cat > a.txt <<'EOF'\nhello\n$ not a prompt\nEOF\n$ wc -l a.txt\n1 a.txt", "console"), "cat > a.txt <<'EOF'\nhello\n$ not a prompt\nEOF\nwc -l a.txt");
  // An escaped backslash ends the command; a here-string and a shift start no heredoc.
  assert.equal(commandOf("$ echo a\\\\\nout", "console"), "echo a\\\\");
  assert.equal(commandOf("$ cat <<< hi\nhi\n$ echo $((1<<2))\n4", "console"), "cat <<< hi\necho $((1<<2))");
  // A "#" in quotes or inside a word starts no comment, so the heredoc after it is still the command's.
  assert.equal(commandOf("$ gh issue create --title 'Fix #12' --body-file - <<'EOF'\nThe body\nEOF\nhttps://github.com/o/r/issues/13", "console"), "gh issue create --title 'Fix #12' --body-file - <<'EOF'\nThe body\nEOF");
  assert.equal(commandOf("$ curl -d @- https://example.com/api#v2 <<EOF\n{}\nEOF\nok", "console"), "curl -d @- https://example.com/api#v2 <<EOF\n{}\nEOF");
  // A comment's "<<" or "\\" starts nothing.
  assert.equal(commandOf("$ make # then <<EOF\nbuilt\n$ ls # see \\\nMakefile", "console"), "make # then <<EOF\nls # see \\");
  // A "#" right after a variable or a closing quote is part of the word, not a comment: it starts no comment and
  // does not hide a trailing continuation or heredoc.
  assert.equal(commandOf("$ echo $DIR#frag \\\ncontinued-arg", "console"), "echo $DIR#frag \\\ncontinued-arg");
  assert.equal(commandOf("$ echo ${DIR}#frag \\\nnext", "console"), "echo ${DIR}#frag \\\nnext");
  assert.equal(commandOf("$ echo \"a\"#b \\\nnext", "console"), "echo \"a\"#b \\\nnext");
  assert.equal(commandOf("$ echo $DIR#frag <<EOF\nbody\nEOF\nok", "console"), "echo $DIR#frag <<EOF\nbody\nEOF");
});

test("commandOf keeps a prompted command's quoted string that spans lines", () => {
  assert.equal(commandOf('$ git commit -m "Fix login\n\nThe token expired too early."\n[main 1a2b3c4] Fix login\n$ git push', "console"), 'git commit -m "Fix login\n\nThe token expired too early."\ngit push');
  assert.equal(commandOf('$ echo "first \\\nsecond\nthird"\nout', "console"), 'echo "first \\\nsecond\nthird"');
  assert.equal(commandOf("$ printf $'first \\\nsecond\nthird'\nout", "console"), "printf $'first \\\nsecond\nthird'");
  // An escaped quote opens nothing; a quote that does not close before the next prompt takes no output along.
  assert.equal(commandOf("$ echo it\\'s\nit's\n$ echo that's\nout", "console"), "echo it\\'s\necho that's");
});

test("commandOf drops the shell's \"> \" prompt from the lines a prompted command goes on in", () => {
  assert.equal(commandOf("$ docker run --rm \\\n> -p 8080:80 \\\n> nginx\n3f2a", "console"), "docker run --rm \\\n-p 8080:80 \\\nnginx");
  assert.equal(commandOf("$ cat > a.txt <<EOF\n> hello\n>\n>   there\n> EOF\n$ wc -l a.txt\n3 a.txt", "console"), "cat > a.txt <<EOF\nhello\n\n  there\nEOF\nwc -l a.txt");
  assert.equal(commandOf('$ git commit -m "Fix login\n> \n> The token expired."\n[main 1a2b3c4] Fix login', "console"), 'git commit -m "Fix login\n\nThe token expired."');
  // Without a prompt on every line, a "> " is the text's own (a Markdown quote), and an indented one a redirect.
  assert.equal(commandOf("$ cat > a.md <<EOF\n> a quote\ntext\nEOF\nok", "console"), "cat > a.md <<EOF\n> a quote\ntext\nEOF");
  assert.equal(commandOf('$ gh pr comment 7 -b "Hi\n> a quote\n\nYes"\nok', "console"), 'gh pr comment 7 -b "Hi\n> a quote\n\nYes"');
  assert.equal(commandOf("$ curl -s https://example.com \\\n  > out.txt\nok", "console"), "curl -s https://example.com \\\n  > out.txt");
});

test("commandOf keeps the line after a prompted command that ends in &&, || or |", () => {
  assert.equal(commandOf("$ cd web &&\n  npm install\nadded 3 packages\n$ cat log |\n> grep x\nx", "console"), "cd web &&\n  npm install\ncat log |\ngrep x");
  // A prompt on the next line is still dropped; an operator in quotes joins nothing.
  assert.equal(commandOf("$ make ||\n$ echo 'a &&'\na &&", "console"), "make ||\necho 'a &&'");
});

test("shellTokens colors program, sudo, flags, strings, operators and comments", () => {
  const k = (l: string) => shellTokens(l).filter((t) => t.k).map((t) => `${t.k}:${t.t}`);
  assert.deepEqual(k("sudo xcode-select -s /Applications/Xcode.app"), ["sudo:sudo", "cmd:xcode-select", "flag:-s"]);
  assert.deepEqual(k('FOO=1 git commit -m "fix it" && npm test # run'), ["var:FOO=1", "cmd:git", "flag:-m", 'str:"fix it"', "op:&&", "cmd:npm", "com:# run"]);
  assert.equal(shellTokens("a  b").map((t) => t.t).join(""), "a  b");
});

test("a backslash in single quotes is plain text, so the string ends at the next quote", () => {
  const k = (l: string) => shellTokens(l).filter((t) => t.k).map((t) => `${t.k}:${t.t}`);
  assert.deepEqual(k("tr '\\' '/' | sort -u # unique"), ["cmd:tr", "str:'\\'", "str:'/'", "op:|", "cmd:sort", "flag:-u", "com:# unique"]);
  // $'…' and double quotes do have escapes.
  assert.deepEqual(k("echo $'it\\'s' | cat"), ["cmd:echo", "str:'it\\'s'", "op:|", "cmd:cat"]);
  assert.deepEqual(k('echo "a \\" b" | cat'), ["cmd:echo", 'str:"a \\" b"', "op:|", "cmd:cat"]);
  // The comment after such a string is seen as one: its "\\" does not pull the output into the command Run starts.
  assert.equal(commandOf("$ tr '\\' / < paths.txt # ends in \\\na/b", "console"), "tr '\\' / < paths.txt # ends in \\");
});

test("heredoc delimiters are read from tokens, not quoted strings or shifts, and allow backslash-quoted words", () => {
  // Single-quoted and double-quoted <<EOF must not start a heredoc or swallow following output and prompts.
  assert.equal(commandOf("$ grep '<<EOF' script.sh\ncat <<EOF\nhello\n$ ls\nREADME.md", "console"), "grep '<<EOF' script.sh\nls");
  assert.equal(commandOf('$ echo "use <<EOF for heredocs"\nuse <<EOF for heredocs\n$ pwd\n/home', "console"), 'echo "use <<EOF for heredocs"\npwd');
  // A quoted <<EOF before a real heredoc must not hide the real delimiter.
  assert.equal(commandOf("$ echo '<<EOF' && cat <<END\nbody\nEND\nok", "console"), "echo '<<EOF' && cat <<END\nbody\nEND");
  // An arithmetic shift with variable names starts no heredoc.
  assert.equal(commandOf("$ echo $((a<<b))\n8\n$ ls\nfile.txt", "console"), "echo $((a<<b))\nls");
  // Backslash-quoted and <<- heredoc delimiters are recognized.
  assert.equal(commandOf("$ cat <<\\EOF > a.txt\nhello\nEOF\nok", "console"), "cat <<\\EOF > a.txt\nhello\nEOF");
  assert.equal(commandOf("$ cat <<-\\EOF\n\thello\n\tEOF\nok", "console"), "cat <<-\\EOF\n\thello\n\tEOF");
  assert.equal(commandOf("$ cat <<-'EOF'\n\thello\n\tEOF\nok", "console"), "cat <<-'EOF'\n\thello\n\tEOF");
  assert.equal(commandOf('$ cat <<- "EOF"\n\thello\n\tEOF\nok', "console"), 'cat <<- "EOF"\n\thello\n\tEOF');
});

test("arithmetic shifts with spaces start no heredoc", () => {
  assert.equal(commandOf("$ echo $(( a << b ))\n8\n$ ls\nfile.txt", "console"), "echo $(( a << b ))\nls");
  assert.equal(commandOf("$ (( a << b )) && echo ok\nok\n$ pwd\n/home", "console"), "(( a << b )) && echo ok\npwd");
  assert.equal(commandOf("$ echo $(( a << b )) && cat <<EOF\nbody\nEOF\nok", "console"), "echo $(( a << b )) && cat <<EOF\nbody\nEOF");
  assert.equal(commandOf("$ echo $(cat <<'EOF')\nbody\nEOF\nok", "console"), "echo $(cat <<'EOF')\nbody\nEOF");
});
