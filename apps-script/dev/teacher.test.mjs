
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const teacherPath = fileURLToPath(new URL('../Teacher.html', import.meta.url));
const teacherHtml = fs.readFileSync(teacherPath, 'utf8');

test('老師頁有簽到進度條及百分比', () => {
  assert.match(teacherHtml, /id="attendance-progress"/);
  assert.match(teacherHtml, /id="attendance-progress-fill"/);
  assert.match(teacherHtml, /id="attendance-percent"/);
});

test('簽到進度條的無障礙標籤包含中英文', () => {
  assert.match(
    teacherHtml,
    /aria-label="簽到進度 Attendance progress"/
  );
});
