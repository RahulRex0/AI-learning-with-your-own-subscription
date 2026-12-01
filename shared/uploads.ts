export const studyFileLimit = 5 * 1024 * 1024;
export const studyFileTypes = 'PDF, images, Word, PowerPoint, or text files';

const formatsByExtension = {
  pdf: { kind: 'pdf', mimeType: 'application/pdf' },
  png: { kind: 'image', mimeType: 'image/png' },
  jpg: { kind: 'image', mimeType: 'image/jpeg' },
  jpeg: { kind: 'image', mimeType: 'image/jpeg' },
  webp: { kind: 'image', mimeType: 'image/webp' },
  docx: { kind: 'word', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  pptx: { kind: 'slides', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  txt: { kind: 'text', mimeType: 'text/plain' },
  md: { kind: 'text', mimeType: 'text/markdown' },
  csv: { kind: 'text', mimeType: 'text/csv' },
  tsv: { kind: 'text', mimeType: 'text/tab-separated-values' },
  json: { kind: 'text', mimeType: 'application/json' },
} as const;

export type StudyFileKind = (typeof formatsByExtension)[keyof typeof formatsByExtension]['kind'];
type StudyFileFormat = { kind: StudyFileKind; mimeType: string };
const formats = Object.values(formatsByExtension);
export const studyFileAccept = [
  ...Object.keys(formatsByExtension).map(extension => '.' + extension),
  ...new Set(formats.map(format => format.mimeType)),
].join(',');

export function studyFileFormat(name: string, type?: string): StudyFileFormat | undefined {
  const extension = name.toLowerCase().split('.').at(-1);
  if (extension && Object.hasOwn(formatsByExtension, extension)) {
    return formatsByExtension[extension as keyof typeof formatsByExtension];
  }
  const mimeType = type?.trim().toLowerCase();
  const format = formats.find(item => item.mimeType === mimeType);
  if (format) return format;
  if (mimeType && /^text\/[a-z+.-]+$/i.test(mimeType)) return { kind: 'text', mimeType };
  return undefined;
}

export function isStudyFile(file: { name: string; size: number; type?: string }): boolean {
  return file.size <= studyFileLimit && Boolean(studyFileFormat(file.name, file.type));
}
