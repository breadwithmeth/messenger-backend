/**
 * multer читает имя файла как latin1, хотя браузер присылает UTF-8:
 * «Договор.pdf» превращается в «Ð\u0094Ð¾…». Возвращаем исходное имя.
 */
export function decodeUploadFilename(name: string): string {
  // Символы за пределами latin1 значат, что имя уже прочитано правильно.
  if (/[^\u0000-\u00ff]/.test(name)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? name : decoded;
}
