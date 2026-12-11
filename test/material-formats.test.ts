import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { PDFDocument } from 'pdf-lib';
import { strToU8, zipSync } from 'fflate';
import { extractMaterial } from '../server/material-extract';
import { runTutor } from '../server/tutor';
import { isStudyFile, studyFileFormat, studyFileLimit } from '../shared/uploads';

const scan = new URL('./fixtures/ocr-printed.png', import.meta.url);
const printedPhrase = /MERCURY\s+ORBITS\s+THE\s+SUN/i;
const xmlns = 'http://schemas.openxmlformats.org';
const format = (name: string) => studyFileFormat(name)?.mimeType ?? '';
const formatOwner = { accountId: 'format-test', guestAddress: '127.0.0.10' };
const zip = (files: Record<string, string>) => Buffer.from(zipSync(
  Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)])),
));

test('the browser and API agree on supported study upload types and size', () => {
  assert.equal(studyFileFormat('Lecture.PPTX', '')?.kind, 'slides');
  assert.equal(studyFileFormat('scan.png', 'application/octet-stream')?.kind, 'image');
  assert.equal(studyFileFormat('paper', 'application/pdf')?.kind, 'pdf');
  assert.equal(studyFileFormat('illustration.svg', 'image/svg+xml'), undefined);
  assert.equal(isStudyFile({ name: 'lecture.docx', size: studyFileLimit }), true);
  assert.equal(isStudyFile({ name: 'lecture.docx', size: studyFileLimit + 1 }), false);
});

test('local OCR extracts printed image text and retains mixed PDF page numbers', async () => {
  const png = await readFile(scan);
  assert.match(await extractMaterial(formatOwner, 'image', png, 'image/png'), printedPhrase);

  const pdf = await PDFDocument.create();
  const scannedPage = pdf.addPage([540, 105]);
  const image = await pdf.embedPng(png);
  scannedPage.drawImage(image, { x: 0, y: 0, width: 540, height: 105 });
  pdf.addPage().drawText('Saturn has visible rings.');
  const text = await extractMaterial(formatOwner, 'pdf', Buffer.from(await pdf.save()), 'application/pdf');
  assert.match(text, /^\[Page 1\]\nMERCURY\s+ORBITS\s+THE\s+SUN/i);
  assert.match(text, /\[Page 2\]\nSaturn has visible rings\./);
});

test('material extraction reserves capacity across accounts and guest addresses until completion', async () => {
  const image = await loadImage(await readFile(scan));
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext('2d').drawImage(image, 0, 0);
  const jpeg = canvas.toBuffer('image/jpeg', 92);
  const webp = canvas.toBuffer('image/webp', 92);

  const first = { accountId: 'learner-a', guestAddress: '127.0.0.11' };
  const second = { accountId: 'learner-b', guestAddress: '127.0.0.12' };
  const running = [
    extractMaterial(first, 'image', jpeg, 'image/jpeg'),
    extractMaterial(second, 'image', webp, 'image/webp'),
  ];
  const sameAccount = assert.rejects(
    Promise.resolve().then(() => extractMaterial({ ...first, guestAddress: '127.0.0.13' }, 'image', jpeg, 'image/png')),
    { status: 429 },
  );
  const sameGuestAddress = assert.rejects(
    Promise.resolve().then(() => extractMaterial({ accountId: 'learner-c', guestAddress: first.guestAddress }, 'image', jpeg, 'image/png')),
    { status: 429 },
  );
  const atCapacity = assert.rejects(
    Promise.resolve().then(() => extractMaterial({ accountId: 'learner-d', guestAddress: null }, 'image', jpeg, 'image/png')),
    { status: 503 },
  );
  const allRunning = Promise.all(running);
  await Promise.all([sameAccount, sameGuestAddress, atCapacity]);
  assert.match(await running[0], printedPhrase);
  await assert.rejects(extractMaterial(first, 'image', jpeg, 'image/png'), { status: 415 });
  for (const text of await allRunning) assert.match(text, printedPhrase);
});

test('extracts Word text and maps re-ordered PowerPoint slides to presentation positions', async () => {
  const wordText = `<w:document xmlns:w="${xmlns}/wordprocessingml/2006/main"><w:body>
    <w:p><w:r><w:t>Velocity &amp; acceleration</w:t></w:r></w:p>
    <w:p><w:r><w:t>Use metres per second.</w:t></w:r></w:p>
  </w:body></w:document>`;
  assert.equal(await extractMaterial(formatOwner, 'word', zip({ 'word/document.xml': wordText }), format('lesson.docx')),
    'Velocity & acceleration\nUse metres per second.');

  const slideXml = (text: string) => `<p:sld xmlns:p="${xmlns}/presentationml/2006/main" xmlns:a="${xmlns}/drawingml/2006/main">
    <a:p><a:r><a:t>${text}</a:t></a:r></a:p>
  </p:sld>`;
  const manifest = `<p:presentation xmlns:p="${xmlns}/presentationml/2006/main" xmlns:r="${xmlns}/officeDocument/2006/relationships">
    <p:sldIdLst><p:sldId id="258" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst>
  </p:presentation>`;
  const rels = `<Relationships xmlns="${xmlns}/package/2006/relationships">
    <Relationship Id="rId1" Type="${xmlns}/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
    <Relationship Id="rId2" Type="${xmlns}/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
  </Relationships>`;
  const slides = await extractMaterial(formatOwner, 'slides', zip({
    'ppt/presentation.xml': manifest,
    'ppt/_rels/presentation.xml.rels': rels,
    'ppt/slides/slide1.xml': slideXml('Velocity is displacement over time.'),
    'ppt/slides/slide2.xml': slideXml('Acceleration is change in velocity over time.'),
  }), format('lesson.pptx'));
  assert.equal(slides, '[Slide 1]\nAcceleration is change in velocity over time.\n\n[Slide 2]\nVelocity is displacement over time.');
});

test('extracts UTF-16 Office XML in either byte order', async () => {
  const wordText = `\uFEFF<?xml version="1.0" encoding="UTF-16"?>
    <w:document xmlns:w="${xmlns}/wordprocessingml/2006/main"><w:body>
      <w:p><w:r><w:t>Température à 20 °C</w:t></w:r></w:p>
    </w:body></w:document>`;
  const littleEndian = Buffer.from(wordText, 'utf16le');
  for (const xml of [littleEndian, Buffer.from(littleEndian).swap16()]) {
    const document = Buffer.from(zipSync({ 'word/document.xml': xml }));
    assert.equal(await extractMaterial(formatOwner, 'word', document, format('lesson.docx')), 'Température à 20 °C');
  }
});

test('Office extraction rejects unsupported XML and bounds expanded selected parts', async () => {
  const document = `<w:document xmlns:w="${xmlns}/wordprocessingml/2006/main"><w:t>Plain text</w:t></w:document>`;
  await assert.rejects(extractMaterial(formatOwner, 'word', zip({ 'word/document.xml': '<!DOCTYPE document>' + document }), format('sample.docx')), { status: 422 });
  const overBudget = document.replace('Plain text', 'a'.repeat(3 * 1024 * 1024 + 1));
  await assert.rejects(extractMaterial(formatOwner, 'word', zip({ 'word/document.xml': overBudget }), format('sample.docx')), { status: 422 });
});

test('the tutor receives slide numbers and credits the matching study excerpt', async t => {
  const previous = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46370';
  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = previous;
  });
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    const request = JSON.parse(body.messages.at(-1).content);
    assert.equal(request.studyExcerpts[0].name, 'Lesson.pptx');
    assert.equal(request.studyExcerpts[0].slide, 2);
    assert.equal(request.studyExcerpts[0].page, undefined);
    const content = JSON.stringify({
      text: 'The slide explains acceleration. [M1]', activity: 'learning', components: [],
      materialEvidence: [{ id: 'M1', quote: 'Acceleration is change in velocity over time.' }],
    });
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  });
  const answer = await runTutor({
    mode: 'personal', sourceMode: 'materials', provider: { id: 'ollama', model: 'test' },
    materials: [{ name: 'Lesson.pptx', content: '[Slide 1]\nIntroduction\n\n[Slide 2]\nAcceleration is change in velocity over time.' }],
    messages: [{ role: 'user', content: 'Explain acceleration using slide 2' }],
  });
  assert.match(answer.text, /Study excerpts provided: Lesson\.pptx, slide 2\./);
});
