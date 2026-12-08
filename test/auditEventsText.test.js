const test = require('node:test');
const assert = require('node:assert');
const { asText } = require('../src/auditEvents');

// What the message formatter would turn into a link or an inline picture:
// a web address that is not inside a code span.
function liveAddresses(text) {
  return text.replace(/`[^`]+`/g, '').match(/https?:\/\/\S+/gi) || [];
}

test('a web address in audit details is shown as code, not as a link or picture', () => {
  const out = asText('look https://evil.example/x.png and [Click to review](https://evil.example/a) please');
  assert.deepStrictEqual(liveAddresses(out), []);
  assert.ok(out.includes('`https://evil.example/x.png`'));
});

test('backticks a member typed cannot open the code span early', () => {
  assert.deepStrictEqual(liveAddresses(asText('`` ` https://evil.example/x.png')), []);
  assert.deepStrictEqual(liveAddresses(asText('`https://evil.example/x.png')), []);
});

test('a cut at the length limit never leaves an address live', () => {
  const out = asText('a'.repeat(1010) + ' https://evil.example/' + 'b'.repeat(50));
  assert.ok(out.length <= 1024);
  assert.deepStrictEqual(liveAddresses(out), []);
});

test('plain text is left as it is', () => {
  assert.strictEqual(asText('spam'), 'spam');
  assert.strictEqual(asText('5 minutes'), '5 minutes');
});
