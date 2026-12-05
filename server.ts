import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import multer from 'multer';

dotenv.config();

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const isProduction = process.env.NODE_ENV === 'production';

// Express JSON & URL-encoded body size limits (16mb supports base64 fallback for <=10MB files)
app.use(express.json({ limit: '16mb' }));
app.use(express.urlencoded({ limit: '16mb', extended: true }));

// Ensure upload and chunk storage directories exist
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
const CHUNKS_DIR = path.resolve(UPLOADS_DIR, 'chunks');

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
if (!fs.existsSync(CHUNKS_DIR)) {
  fs.mkdirSync(CHUNKS_DIR, { recursive: true });
}

// Multer storage for direct upload (unlimited file size)
const directStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const uniqueId = `file_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    cb(null, `${uniqueId}${ext}`);
  }
});

const upload = multer({
  storage: directStorage
});

function sanitizeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[a-zA-Z0-9_-]{4,120}$/.test(trimmed)) return null;
  return trimmed;
}

// Multer storage for chunked upload (unlimited total file size)
const chunkStorage = multer.diskStorage({
  destination: (req, _file, cb) => {
    const uploadId = sanitizeId(req.body?.uploadId);
    if (!uploadId) {
      return cb(new Error('유효하지 않은 uploadId입니다.'), CHUNKS_DIR);
    }
    const targetDir = path.join(CHUNKS_DIR, uploadId);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    cb(null, targetDir);
  },
  filename: (req, _file, cb) => {
    const chunkIdx = Number(req.body?.chunkIndex);
    if (!Number.isInteger(chunkIdx) || chunkIdx < 0) {
      return cb(new Error('유효하지 않은 chunkIndex입니다.'), 'invalid-part');
    }
    cb(null, `part-${chunkIdx}`);
  }
});

const chunkUpload = multer({
  storage: chunkStorage
});

// Serve PDF.js CMaps & standard fonts for non-ASCII / CJK PDF rendering
app.use('/pdfjs-assets/cmaps', express.static(path.resolve(process.cwd(), 'node_modules/pdfjs-dist/cmaps')));
app.use('/pdfjs-assets/standard_fonts', express.static(path.resolve(process.cwd(), 'node_modules/pdfjs-dist/standard_fonts')));

function buildContentDisposition(type: 'inline' | 'attachment', originalName: string): string {
  const safeAscii = (originalName || 'download').replace(/[^\x20-\x7E]+/g, '_').replace(/["\\]/g, '_');
  const encodedName = encodeURIComponent(originalName || 'download');
  return `${type}; filename="${safeAscii}"; filename*=UTF-8''${encodedName}`;
}

// API: Direct File Upload (unlimited size)
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    req.setTimeout(0);
    res.setTimeout(0);
    if (!req.file) {
      return res.status(400).json({ success: false, message: '업로드할 파일이 없습니다.' });
    }
    const fileId = path.parse(req.file.filename).name;
    const safeOriginalName = (typeof req.body?.originalName === 'string' && req.body.originalName.trim())
      ? req.body.originalName.trim()
      : req.file.originalname;
    const meta = {
      id: fileId,
      originalName: safeOriginalName,
      mimeType: req.file.mimetype,
      size: req.file.size,
      filename: req.file.filename,
      uploadedAt: Date.now()
    };
    await fs.promises.writeFile(path.join(UPLOADS_DIR, `${fileId}.meta.json`), JSON.stringify(meta, null, 2));

    return res.json({
      success: true,
      fileId,
      fileUrl: `/api/files/${fileId}`,
      fileName: safeOriginalName,
      fileSize: req.file.size,
      mimeType: req.file.mimetype
    });
  } catch (err) {
    console.error('[Upload Direct Error]:', err);
    return res.status(500).json({ success: false, message: '파일 업로드 처리 중 오류가 발생했습니다.' });
  }
});

// API: Raw Binary File Upload (fast zero-multipart streaming for files up to 50MB)
app.post('/api/upload-raw', (req, res) => {
  try {
    req.setTimeout(0);
    res.setTimeout(0);
    const rawNameHeader = typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : '';
    let safeOriginalName = 'upload.bin';
    if (rawNameHeader) {
      try {
        safeOriginalName = decodeURIComponent(rawNameHeader).trim() || 'upload.bin';
      } catch (_) {
        safeOriginalName = rawNameHeader.trim() || 'upload.bin';
      }
    }
    const mimeType = typeof req.headers['x-file-type'] === 'string' && req.headers['x-file-type'].trim()
      ? req.headers['x-file-type'].trim()
      : 'application/octet-stream';

    const ext = path.extname(safeOriginalName);
    const fileId = `file_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const storedFilename = `${fileId}${ext}`;
    const filePath = path.join(UPLOADS_DIR, storedFilename);
    const writeStream = fs.createWriteStream(filePath, { highWaterMark: 512 * 1024 });

    let totalBytes = 0;
    let settled = false;
    const MAX_RAW_BYTES = 50 * 1024 * 1024;

    const cleanupOnFail = () => {
      fs.promises.unlink(filePath).catch(() => {});
    };

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_RAW_BYTES && !settled) {
        settled = true;
        req.destroy();
        writeStream.destroy();
        cleanupOnFail();
        if (!res.headersSent) {
          res.status(413).json({ success: false, message: '직접 업로드 용량 제한을 초과했습니다.' });
        }
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      writeStream.destroy();
      cleanupOnFail();
      console.error('[Upload Raw Req Error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: '파일 전송 중 오류가 발생했습니다.' });
      }
    });

    writeStream.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupOnFail();
      console.error('[Upload Raw Write Error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: '파일 저장 중 오류가 발생했습니다.' });
      }
    });

    writeStream.on('finish', async () => {
      if (settled) return;
      settled = true;
      try {
        const meta = {
          id: fileId,
          originalName: safeOriginalName,
          mimeType,
          size: totalBytes,
          filename: storedFilename,
          uploadedAt: Date.now()
        };
        await fs.promises.writeFile(path.join(UPLOADS_DIR, `${fileId}.meta.json`), JSON.stringify(meta, null, 2));
        return res.json({
          success: true,
          fileId,
          fileUrl: `/api/files/${fileId}`,
          fileName: safeOriginalName,
          fileSize: totalBytes,
          mimeType
        });
      } catch (metaErr) {
        console.error('[Upload Raw Meta Error]:', metaErr);
        cleanupOnFail();
        if (!res.headersSent) {
          return res.status(500).json({ success: false, message: '파일 메타데이터 저장 실패' });
        }
      }
    });

    req.pipe(writeStream);
  } catch (err) {
    console.error('[Upload Raw Error]:', err);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: '파일 업로드 처리 중 오류가 발생했습니다.' });
    }
  }
});

// API: JSON Base64 File Upload (fallback when multipart/form-data is intercepted by proxy)
app.post('/api/upload-base64', async (req, res) => {
  try {
    const { originalName, mimeType, dataBase64 } = req.body || {};
    if (typeof originalName !== 'string' || !originalName.trim() || typeof dataBase64 !== 'string') {
      return res.status(400).json({ success: false, message: '업로드 파일 데이터가 올바르지 않습니다.' });
    }
    const safeOriginalName = originalName.trim();
    const ext = path.extname(safeOriginalName);
    const fileId = `file_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const storedFilename = `${fileId}${ext}`;
    const filePath = path.join(UPLOADS_DIR, storedFilename);
    const buffer = Buffer.from(dataBase64, 'base64');
    await fs.promises.writeFile(filePath, buffer);

    const meta = {
      id: fileId,
      originalName: safeOriginalName,
      mimeType: (typeof mimeType === 'string' && mimeType) ? mimeType : 'application/octet-stream',
      size: buffer.length,
      filename: storedFilename,
      uploadedAt: Date.now()
    };
    await fs.promises.writeFile(path.join(UPLOADS_DIR, `${fileId}.meta.json`), JSON.stringify(meta, null, 2));

    return res.json({
      success: true,
      fileId,
      fileUrl: `/api/files/${fileId}`,
      fileName: safeOriginalName,
      fileSize: buffer.length,
      mimeType: meta.mimeType
    });
  } catch (err) {
    console.error('[Upload Base64 Error]:', err);
    return res.status(500).json({ success: false, message: '파일 업로드 처리 중 오류가 발생했습니다.' });
  }
});

interface ChunkUploadSession {
  info: {
    uploadId: string;
    fileName: string;
    fileSize: number;
    fileType: string;
    totalChunks: number;
    chunkSize: number;
    directWrite: boolean;
    finalFilename: string;
    createdAt: number;
  };
  received: Set<number>;
}

const activeChunkSessions = new Map<string, ChunkUploadSession>();

// API: Chunked File Upload - Step 1: Initialize (pre-allocates sparse file for zero-merge direct-offset streaming)
app.post('/api/upload-chunk/init', async (req, res) => {
  try {
    const { fileName, fileSize, fileType, totalChunks, chunkSize } = req.body;
    const numericFileSize = Number(fileSize);
    const numericTotalChunks = Number(totalChunks);
    const numericChunkSize = Number(chunkSize);
    if (!fileName || !Number.isInteger(numericTotalChunks) || numericTotalChunks < 1) {
      return res.status(400).json({ success: false, message: '파일명 및 청크 정보가 올바르지 않습니다.' });
    }
    const uploadId = `chunk_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const uploadDir = path.join(CHUNKS_DIR, uploadId);
    await fs.promises.mkdir(uploadDir, { recursive: true });

    const ext = path.extname(String(fileName));
    const finalFilename = `${uploadId}${ext}`;
    const finalFilePath = path.join(UPLOADS_DIR, finalFilename);
    const validDirectWrite = Number.isInteger(numericChunkSize) && numericChunkSize > 0
      && Number.isFinite(numericFileSize) && numericFileSize > 0;

    if (validDirectWrite) {
      const fh = await fs.promises.open(finalFilePath, 'w');
      try {
        await fh.truncate(numericFileSize);
      } finally {
        await fh.close();
      }
    }

    const info: ChunkUploadSession['info'] = {
      uploadId,
      fileName: String(fileName),
      fileSize: Number.isFinite(numericFileSize) ? numericFileSize : 0,
      fileType: fileType || 'application/octet-stream',
      totalChunks: numericTotalChunks,
      chunkSize: validDirectWrite ? numericChunkSize : 0,
      directWrite: validDirectWrite,
      finalFilename,
      createdAt: Date.now()
    };

    activeChunkSessions.set(uploadId, { info, received: new Set<number>() });
    await fs.promises.writeFile(path.join(uploadDir, 'info.json'), JSON.stringify(info, null, 2));

    return res.json({ success: true, uploadId, directWrite: validDirectWrite });
  } catch (err) {
    console.error('[Chunk Init Error]:', err);
    return res.status(500).json({ success: false, message: '분할 업로드 세션 생성 실패' });
  }
});

// API: Chunked File Upload - Step 2A: Fast Raw Direct-Offset Chunk Upload (zero FormData, zero merge copy)
app.post('/api/upload-chunk-raw', async (req, res) => {
  try {
    req.setTimeout(0);
    res.setTimeout(0);
    const uploadId = sanitizeId(req.headers['x-upload-id']);
    const chunkIndex = Number(req.headers['x-chunk-index']);

    if (!uploadId || !Number.isInteger(chunkIndex) || chunkIndex < 0) {
      return res.status(400).json({ success: false, message: '청크 헤더 정보가 올바르지 않습니다.' });
    }

    let session = activeChunkSessions.get(uploadId);
    if (!session) {
      const infoPath = path.join(CHUNKS_DIR, uploadId, 'info.json');
      if (fs.existsSync(infoPath)) {
        const parsedInfo = JSON.parse(await fs.promises.readFile(infoPath, 'utf8'));
        session = { info: parsedInfo, received: new Set<number>() };
        activeChunkSessions.set(uploadId, session);
      }
    }

    if (!session || !session.info.directWrite || session.info.chunkSize <= 0 || chunkIndex >= session.info.totalChunks) {
      return res.status(400).json({ success: false, message: '유효하지 않은 직접 청크 업로드 세션입니다.' });
    }

    const offset = chunkIndex * session.info.chunkSize;
    const expectedMaxBytes = Math.max(0, Math.min(session.info.chunkSize, session.info.fileSize - offset));
    const finalFilePath = path.join(UPLOADS_DIR, path.basename(session.info.finalFilename));

    const writeStream = fs.createWriteStream(finalFilePath, {
      flags: 'r+',
      start: offset,
      highWaterMark: 512 * 1024
    });

    let chunkBytes = 0;
    let settled = false;

    req.on('data', (buf: Buffer) => {
      chunkBytes += buf.length;
      if (chunkBytes > expectedMaxBytes && !settled) {
        settled = true;
        req.destroy();
        writeStream.destroy();
        if (!res.headersSent) {
          res.status(400).json({ success: false, message: '청크 크기가 허용 범위를 초과했습니다.' });
        }
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      writeStream.destroy();
      console.error('[Chunk Raw Req Error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: '청크 전송 중 오류가 발생했습니다.' });
      }
    });

    writeStream.on('error', (err) => {
      if (settled) return;
      settled = true;
      console.error('[Chunk Raw Write Error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: '청크 저장 중 오류가 발생했습니다.' });
      }
    });

    writeStream.on('finish', () => {
      if (settled) return;
      settled = true;
      session!.received.add(chunkIndex);
      return res.json({ success: true, chunkIndex });
    });

    req.pipe(writeStream);
  } catch (err) {
    console.error('[Chunk Raw Error]:', err);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: '청크 업로드 실패' });
    }
  }
});

// API: Chunked File Upload - Step 2B: Multipart Chunk Fallback
app.post('/api/upload-chunk', chunkUpload.single('chunk'), (req, res) => {
  try {
    const uploadId = sanitizeId(req.body?.uploadId);
    const chunkIndex = Number(req.body?.chunkIndex);
    if (!uploadId || !Number.isInteger(chunkIndex) || chunkIndex < 0 || !req.file) {
      return res.status(400).json({ success: false, message: '청크 데이터가 누락되었습니다.' });
    }
    return res.json({ success: true, chunkIndex });
  } catch (err) {
    console.error('[Chunk Upload Error]:', err);
    return res.status(500).json({ success: false, message: '청크 업로드 실패' });
  }
});

// API: Chunked File Upload - Step 3: Complete & Finalize (instant when directWrite was used)
app.post('/api/upload-chunk/complete', async (req, res) => {
  try {
    req.setTimeout(0);
    res.setTimeout(0);
    const uploadId = sanitizeId(req.body?.uploadId);
    if (!uploadId) {
      return res.status(400).json({ success: false, message: 'uploadId가 올바르지 않거나 누락되었습니다.' });
    }

    const uploadDir = path.join(CHUNKS_DIR, uploadId);
    const infoPath = path.join(uploadDir, 'info.json');

    let session = activeChunkSessions.get(uploadId);
    if (!session) {
      if (!fs.existsSync(infoPath)) {
        return res.status(404).json({ success: false, message: '업로드 세션 정보를 찾을 수 없습니다.' });
      }
      const parsedInfo = JSON.parse(await fs.promises.readFile(infoPath, 'utf8'));
      session = { info: parsedInfo, received: new Set<number>() };
    }

    const info = session.info;
    const ext = path.extname(info.fileName);
    const finalFilename = info.finalFilename || `${uploadId}${ext}`;
    const finalFilePath = path.join(UPLOADS_DIR, path.basename(finalFilename));

    if (info.directWrite && info.chunkSize > 0) {
      // Any fallback multipart parts (if mixed) get copied into their exact offset; raw chunks are already on disk
      for (let i = 0; i < info.totalChunks; i++) {
        if (session.received.has(i)) continue;
        const partPath = path.join(uploadDir, `part-${i}`);
        if (!fs.existsSync(partPath)) {
          return res.status(400).json({ success: false, message: `청크 part-${i}가 누락되었습니다.` });
        }
        const offset = i * info.chunkSize;
        await new Promise<void>((resolve, reject) => {
          const rs = fs.createReadStream(partPath, { highWaterMark: 1024 * 1024 });
          const ws = fs.createWriteStream(finalFilePath, { flags: 'r+', start: offset, highWaterMark: 1024 * 1024 });
          rs.on('error', reject);
          ws.on('error', reject);
          ws.on('finish', resolve);
          rs.pipe(ws);
        });
      }
    } else {
      // Verify all chunk parts exist
      for (let i = 0; i < info.totalChunks; i++) {
        const partPath = path.join(uploadDir, `part-${i}`);
        if (!fs.existsSync(partPath)) {
          return res.status(400).json({ success: false, message: `청크 part-${i}가 누락되었습니다.` });
        }
      }

      if (info.totalChunks === 1) {
        await fs.promises.rename(path.join(uploadDir, 'part-0'), finalFilePath);
      } else {
        const writeStream = fs.createWriteStream(finalFilePath, { highWaterMark: 1024 * 1024 });
        const writeStreamError = new Promise<never>((_resolve, reject) => {
          writeStream.once('error', reject);
        });

        for (let i = 0; i < info.totalChunks; i++) {
          const partPath = path.join(uploadDir, `part-${i}`);
          const readStream = fs.createReadStream(partPath, { highWaterMark: 1024 * 1024 });
          for await (const chunk of readStream) {
            if (!writeStream.write(chunk)) {
              await Promise.race([
                new Promise<void>((resolve) => writeStream.once('drain', resolve)),
                writeStreamError
              ]);
            }
          }
        }
        writeStream.end();

        await Promise.race([
          new Promise<void>((resolve) => writeStream.once('finish', resolve)),
          writeStreamError
        ]);
      }
    }

    const stat = await fs.promises.stat(finalFilePath);
    const meta = {
      id: uploadId,
      originalName: info.fileName,
      mimeType: info.fileType,
      size: stat.size,
      filename: finalFilename,
      uploadedAt: Date.now()
    };
    await fs.promises.writeFile(path.join(UPLOADS_DIR, `${uploadId}.meta.json`), JSON.stringify(meta, null, 2));

    activeChunkSessions.delete(uploadId);
    // Cleanup temporary chunk folder asynchronously without blocking response
    fs.promises.rm(uploadDir, { recursive: true, force: true }).catch(() => {});

    return res.json({
      success: true,
      fileId: uploadId,
      fileUrl: `/api/files/${uploadId}`,
      fileName: info.fileName,
      fileSize: stat.size,
      mimeType: info.fileType
    });
  } catch (err) {
    console.error('[Chunk Complete Error]:', err);
    return res.status(500).json({ success: false, message: '청크 파일 병합 중 오류가 발생했습니다.' });
  }
});

// API: File Streaming & Range Request Handler (Supports 1000MB Large Files)
app.get('/api/files/:fileId', (req, res) => {
  try {
    const fileId = sanitizeId(req.params.fileId);
    if (!fileId) {
      return res.status(400).send('유효하지 않은 파일 ID입니다.');
    }
    const metaPath = path.join(UPLOADS_DIR, `${fileId}.meta.json`);
    if (!fs.existsSync(metaPath)) {
      return res.status(404).send('파일을 찾을 수 없습니다.');
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const filePath = path.join(UPLOADS_DIR, path.basename(meta.filename));

    if (!fs.existsSync(filePath)) {
      return res.status(404).send('파일 물리 데이터가 존재하지 않습니다.');
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;
    const contentType = (meta.mimeType && meta.mimeType !== 'application/octet-stream')
      ? meta.mimeType
      : (meta.originalName?.toLowerCase().endsWith('.pdf') ? 'application/pdf' : (meta.mimeType || 'application/octet-stream'));
    const disposition = buildContentDisposition('inline', meta.originalName);

    if (range && fileSize > 0) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const parsedEnd = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const end = Math.min(fileSize - 1, Number.isNaN(parsedEnd) ? fileSize - 1 : parsedEnd);

      if (Number.isNaN(start) || start < 0 || start >= fileSize || end < start) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).send('요청 범위를 만족할 수 없습니다.');
        return;
      }

      const chunksize = end - start + 1;
      const fileStream = fs.createReadStream(filePath, { start, end });
      fileStream.on('error', (streamErr) => {
        console.error('[Serve Range Stream Error]:', streamErr);
        if (!res.headersSent) res.status(500).send('파일 전송 중 오류가 발생했습니다.');
        else res.end();
      });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
        'Content-Disposition': disposition
      });
      fileStream.pipe(res);
    } else {
      const fileStream = fs.createReadStream(filePath);
      fileStream.on('error', (streamErr) => {
        console.error('[Serve Stream Error]:', streamErr);
        if (!res.headersSent) res.status(500).send('파일 전송 중 오류가 발생했습니다.');
        else res.end();
      });
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Disposition': disposition
      });
      fileStream.pipe(res);
    }
  } catch (err) {
    console.error('[Serve File Error]:', err);
    return res.status(500).send('파일 전송 중 오류가 발생했습니다.');
  }
});

// API: Direct Attachment Download
app.get('/api/files/:fileId/download', (req, res) => {
  try {
    const fileId = sanitizeId(req.params.fileId);
    if (!fileId) {
      return res.status(400).send('유효하지 않은 파일 ID입니다.');
    }
    const metaPath = path.join(UPLOADS_DIR, `${fileId}.meta.json`);
    if (!fs.existsSync(metaPath)) {
      return res.status(404).send('파일을 찾을 수 없습니다.');
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const filePath = path.join(UPLOADS_DIR, path.basename(meta.filename));

    if (!fs.existsSync(filePath)) {
      return res.status(404).send('파일 물리 데이터가 존재하지 않습니다.');
    }

    const stat = fs.statSync(filePath);
    res.setHeader('Content-Disposition', buildContentDisposition('attachment', meta.originalName));
    res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);

    const fileStream = fs.createReadStream(filePath);
    fileStream.on('error', (streamErr) => {
      console.error('[Download Stream Error]:', streamErr);
      if (!res.headersSent) res.status(500).send('다운로드 실패');
      else res.end();
    });
    fileStream.pipe(res);
  } catch (err) {
    console.error('[Download File Error]:', err);
    return res.status(500).send('다운로드 실패');
  }
});

// API: Delete File from Server
app.delete('/api/files/:fileId', (req, res) => {
  try {
    const fileId = sanitizeId(req.params.fileId);
    if (!fileId) {
      return res.status(400).json({ success: false, message: '유효하지 않은 파일 ID입니다.' });
    }
    const metaPath = path.join(UPLOADS_DIR, `${fileId}.meta.json`);
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const filePath = path.join(UPLOADS_DIR, path.basename(meta.filename));
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      fs.unlinkSync(metaPath);
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[Delete File Error]:', err);
    return res.status(500).json({ success: false, message: '파일 삭제 실패' });
  }
});

// Prevent any unmatched /api/* request from falling through to Vite SPA HTML 200 fallback
app.use('/api', (_req, res) => {
  return res.status(404).json({
    success: false,
    message: '요청한 API 경로를 찾을 수 없습니다.'
  });
});

// API & Multer upload error handling (always JSON for /api/*)
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err) {
    if (err.name === 'MulterError' || req.path.startsWith('/api')) {
      return res.status(err.status || (err.name === 'MulterError' ? 400 : 500)).json({
        success: false,
        message: `업로드 처리 중 오류가 발생했습니다: ${err.message || '알 수 없는 오류'}`
      });
    }
  }
  next(err);
});

async function startServer() {
  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(process.cwd(), 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(process.cwd(), 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`QuickDrop Live server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
