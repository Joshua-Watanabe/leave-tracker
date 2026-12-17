// Checks the .xlsx writer by reading the zip back with an independent reader and an independent checksum.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';

const source = fs.readFileSync(new URL('../public/xlsx.js', import.meta.url), 'utf8');
const { buildXlsx, columnName } = new Function(`${source}\nreturn { buildXlsx, columnName };`)();

// Minimal zip reader for stored files: returns { name: { text, crcOk } }
function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50, 'end of central directory');
  const count = view.getUint16(end + 10, true);
  let p = view.getUint32(end + 16, true);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(p, true), 0x02014b50, 'central entry');
    const method = view.getUint16(p + 10, true), crc = view.getUint32(p + 16, true), size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true), extraLen = view.getUint16(p + 30, true), commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    assert.equal(method, 0, 'stored');
    assert.equal(view.getUint32(local, true), 0x04034b50, 'local header');
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + size);
    out[name] = { text: new TextDecoder().decode(data), crcOk: zlib.crc32(data) === crc };
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const sheets = [
  { name: 'Leave', widths: [12, 20], rows: [['Date', 'Note'], [{ date: '2026-12-21' }, 'Għada <b> & "quotes"'], [{ date: '2027-01-04' }, '=1+1']] },
  { name: 'Balances', widths: [8, 10], rows: [['Year', 'Left (h)'], [2026, 101.3], [2027, null]] }
];
const zip = readZip(buildXlsx(sheets));

test('the file is a valid zip with every part an .xlsx needs and correct checksums', () => {
  for (const name of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']) {
    assert.ok(zip[name], `missing ${name}`);
    assert.ok(zip[name].crcOk, `bad checksum for ${name}`);
  }
});

test('sheets keep their names and order', () => {
  const wb = zip['xl/workbook.xml'].text;
  assert.ok(wb.indexOf('name="Leave"') < wb.indexOf('name="Balances"'));
});

test('dates are real Excel dates and numbers stay numbers', () => {
  const s1 = zip['xl/worksheets/sheet1.xml'].text, s2 = zip['xl/worksheets/sheet2.xml'].text;
  // Anchor: Excel serial 36526 is 1 Jan 2000
  const serial = (y, m, d) => 36526 + (Date.UTC(y, m - 1, d) - Date.UTC(2000, 0, 1)) / 864e5;
  assert.match(s1, new RegExp(`<c r="A2" s="2"><v>${serial(2026, 12, 21)}</v></c>`));
  assert.match(s1, new RegExp(`<c r="A3" s="2"><v>${serial(2027, 1, 4)}</v></c>`));
  assert.match(s2, /<c r="B2"><v>101\.3<\/v><\/c>/); // plain numbers, so a year stays 2026 and not 2026.0
  assert.match(s2, /<c r="A2"><v>2026<\/v><\/c>/);
});

test('text is escaped, Maltese letters survive, and text that looks like a formula stays text', () => {
  const s1 = zip['xl/worksheets/sheet1.xml'].text;
  assert.ok(s1.includes('Għada &lt;b&gt; &amp; &quot;quotes&quot;'));
  assert.match(s1, /<c r="B3" t="inlineStr"><is><t xml:space="preserve">=1\+1<\/t><\/is><\/c>/);
  assert.ok(!s1.includes('<f>'));
});

test('empty cells are left out and the header row is styled and frozen', () => {
  const s2 = zip['xl/worksheets/sheet2.xml'].text;
  assert.ok(!s2.includes('r="B3"'));
  assert.match(s2, /<c r="A1" s="1" t="inlineStr">/);
  assert.match(s2, /state="frozen"/);
});

test('control characters are removed so the XML stays valid', () => {
  const bytes = buildXlsx([{ name: 'A', widths: [10], rows: [['H'], ['bad\u0001char\u0008']] }]);
  assert.ok(readZip(bytes)['xl/worksheets/sheet1.xml'].text.includes('>badchar<'));
});

test('column letters continue past Z', () => {
  assert.deepEqual([0, 25, 26, 27, 51, 52].map(columnName), ['A', 'Z', 'AA', 'AB', 'AZ', 'BA']);
});
