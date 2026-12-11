import path from 'node:path';
import { SaxesParser } from 'saxes';
import yauzl from 'yauzl';

const maxEntries = 5_000;
const maxXmlBytes = 3 * 1024 * 1024;
const maxExpandedBytes = 12 * 1024 * 1024;
const maxSlides = 80;
const wordBody = 'word/document.xml';
const presentation = 'ppt/presentation.xml';
const presentationRels = 'ppt/_rels/presentation.xml.rels';
const slideEntry = /^ppt\/slides\/slide[1-9][0-9]*\.xml$/;
const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const drawingNamespaces = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main',
]);
const presentationNamespaces = new Set([
  'http://schemas.openxmlformats.org/presentationml/2006/main',
  'http://purl.oclc.org/ooxml/presentationml/main',
]);
const relationshipNamespaces = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
]);

function parseXml(xml, listeners) {
  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on('doctype', () => { throw new Error('Office document XML cannot contain a DTD.'); });
  for (const [event, listener] of Object.entries(listeners)) parser.on(event, listener);
  parser.write(xml).close();
}

function readOfficeText(xml, namespaces) {
  let insideText = 0;
  const parts = [];
  parseXml(xml, {
    opentag(tag) {
      if (!namespaces.has(tag.uri)) return;
      if (tag.local === 't') insideText += 1;
      else if (tag.local === 'br') parts.push('\n');
      else if (tag.local === 'tab') parts.push('\t');
    },
    text(value) { if (insideText > 0) parts.push(value); },
    cdata(value) { if (insideText > 0) parts.push(value); },
    closetag(tag) {
      if (!namespaces.has(tag.uri)) return;
      if (tag.local === 't') insideText -= 1;
      else if (tag.local === 'p') parts.push('\n');
    },
  });
  return parts.join('').trim();
}

async function openArchive(bytes) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (error, archive) => {
      if (error) reject(error);
      else resolve(archive);
    });
  });
}

async function listEntries(archive) {
  return new Promise((resolve, reject) => {
    if (archive.entryCount > maxEntries) {
      reject(new Error('This Office archive contains too many pieces.'));
      return;
    }
    const entries = new Map();
    archive.once('error', reject);
    archive.once('end', () => resolve(entries));
    archive.on('entry', entry => {
      const name = entry.fileName;
      if ([wordBody, presentation, presentationRels].includes(name) || slideEntry.test(name)) {
        if (entries.has(name)) {
          reject(new Error('This Office archive has duplicate document pieces.'));
          return;
        }
        entries.set(name, entry);
      }
      archive.readEntry();
    });
    archive.readEntry();
  });
}

async function readEntry(archive, entry, remaining) {
  if (!entry || entry.uncompressedSize > Math.min(maxXmlBytes, remaining)) {
    throw new Error('An Office document piece is missing or exceeds the text-processing limit.');
  }
  const stream = await new Promise((resolve, reject) => {
    archive.openReadStream(entry, (error, content) => error ? reject(error) : resolve(content));
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > Math.min(maxXmlBytes, remaining)) throw new Error('An Office document piece exceeds the text-processing limit.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  return { size, xml: new TextDecoder(encoding, { fatal: true }).decode(bytes) };
}

function slideOrder(manifest, relationships) {
  const targets = new Map();
  parseXml(relationships, {
    opentag(tag) {
      if (tag.local !== 'Relationship') return;
      const id = tag.attributes.Id?.value;
      const target = tag.attributes.Target?.value;
      if (!id || !target || tag.attributes.TargetMode?.value === 'External') return;
      const name = path.posix.normalize(target.startsWith('/') ? target.slice(1) : path.posix.join('ppt', target));
      if (slideEntry.test(name) && tag.attributes.Type?.value.endsWith('/slide')) targets.set(id, name);
    },
  });
  const order = [];
  parseXml(manifest, {
    opentag(tag) {
      if (tag.local !== 'sldId' || !presentationNamespaces.has(tag.uri)) return;
      const attribute = Object.values(tag.attributes).find(item => item.local === 'id' && relationshipNamespaces.has(item.uri));
      order.push(attribute ? targets.get(attribute.value) : undefined);
    },
  });
  return order.slice(0, maxSlides);
}

export async function extractOpenXml(bytes, kind, textLimit) {
  const archive = await openArchive(bytes);
  try {
    const entries = await listEntries(archive);
    if (kind === 'word') {
      return readOfficeText((await readEntry(archive, entries.get(wordBody), maxExpandedBytes)).xml, wordNamespaces);
    }
    if (kind !== 'slides') throw new Error('Unknown Office document type.');
    const manifest = await readEntry(archive, entries.get(presentation), maxExpandedBytes);
    const relationships = await readEntry(archive, entries.get(presentationRels), maxExpandedBytes - manifest.size);
    const order = slideOrder(manifest.xml, relationships.xml);
    let remaining = maxExpandedBytes - manifest.size - relationships.size;
    let used = 0;
    const slides = [];
    for (const [index, name] of order.entries()) {
      if (!name) continue;
      const part = await readEntry(archive, entries.get(name), remaining);
      remaining -= part.size;
      const text = readOfficeText(part.xml, drawingNamespaces);
      if (!text) continue;
      const slide = '[Slide ' + (index + 1) + ']\n' + text;
      slides.push(slide);
      used += slide.length + 2;
      if (used >= textLimit) break;
    }
    return slides.join('\n\n');
  } finally {
    archive.close();
  }
}
