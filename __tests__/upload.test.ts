import formidable from 'formidable';
import { createMocks } from 'node-mocks-http';
import fs from 'fs';
import AdmZip from 'adm-zip';

import { DatabaseFactory } from '../apiUtils/database/DatabaseFactory';
import { StorageFactory } from '../apiUtils/storage/StorageFactory';
import { ZipHelper } from '../apiUtils/helpers/ZipHelper';
import { HashHelper } from '../apiUtils/helpers/HashHelper';
import uploadHandler from '../pages/api/upload';
import {
  FAILED_UPLOAD_WINDOW_MS,
  MAX_FAILED_UPLOAD_ATTEMPTS,
  MAX_FAILED_UPLOAD_ATTEMPTS_ALL_CLIENTS,
  releaseUploadAttempt,
  reserveUploadAttempt,
  resetUploadAttemptsForTests,
  trackedUploadClientsForTests,
} from '../apiUtils/helpers/UploadKeyHelper';

jest.mock('../apiUtils/database/DatabaseFactory');
jest.mock('../apiUtils/storage/StorageFactory');
jest.mock('../apiUtils/helpers/ZipHelper');
jest.mock('../apiUtils/helpers/HashHelper');
jest.mock('formidable');
jest.mock('adm-zip');

describe('Upload API', () => {
  const originalUploadKey = process.env.UPLOAD_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    resetUploadAttemptsForTests();
    process.env.UPLOAD_KEY = originalUploadKey;
  });

  function mockFormWithKey(uploadKey: string) {
    (formidable as unknown as jest.Mock).mockReturnValue({
      parse: jest
        .fn()
        .mockResolvedValue([
          { uploadKey: [uploadKey], runtimeVersion: ['1.0.0'], commitHash: ['abc123'] },
          { file: [{ filepath: 'test.zip' }] },
        ]),
    });
  }

  async function postUpload(ip = '203.0.113.7') {
    const { req, res } = createMocks({ method: 'POST', headers: { 'cf-connecting-ip': ip } });
    await uploadHandler(req, res);
    return res;
  }

  it('rejects a wrong upload key with 401 and stores nothing', async () => {
    mockFormWithKey('wrong-key');
    const res = await postUpload();
    expect(res._getStatusCode()).toBe(401);
    expect(StorageFactory.getStorage).not.toHaveBeenCalled();
  });

  it('blocks a client after too many wrong keys, even with the right key', async () => {
    mockFormWithKey('wrong-key');
    for (let i = 0; i < MAX_FAILED_UPLOAD_ATTEMPTS; i++) {
      expect((await postUpload())._getStatusCode()).toBe(401);
    }
    mockFormWithKey(originalUploadKey as string);
    const blocked = await postUpload();
    expect(blocked._getStatusCode()).toBe(429);
    expect(StorageFactory.getStorage).not.toHaveBeenCalled();
    expect((await postUpload('198.51.100.9'))._getStatusCode()).not.toBe(429);
  });

  it('counts concurrent wrong keys before the body is parsed', async () => {
    mockFormWithKey('wrong-key');
    const statuses = await Promise.all(
      Array.from({ length: MAX_FAILED_UPLOAD_ATTEMPTS + 5 }, () => postUpload())
    ).then((responses) => responses.map((res) => res._getStatusCode()));
    expect(statuses.filter((status) => status === 401)).toHaveLength(MAX_FAILED_UPLOAD_ATTEMPTS);
    expect(statuses.filter((status) => status === 429)).toHaveLength(5);
  });

  it('blocks every client once the shared limit is reached, so rotating IPs does not help', async () => {
    mockFormWithKey('wrong-key');
    for (let i = 0; i < MAX_FAILED_UPLOAD_ATTEMPTS_ALL_CLIENTS; i++) {
      expect((await postUpload(`198.51.100.${i}`))._getStatusCode()).toBe(401);
    }
    expect((await postUpload('192.0.2.1'))._getStatusCode()).toBe(429);
  });

  it('a right key releases only its own reservation', () => {
    for (let i = 0; i < MAX_FAILED_UPLOAD_ATTEMPTS - 1; i++) {
      expect(reserveUploadAttempt('shared-ip')).toBe(true);
    }
    expect(reserveUploadAttempt('shared-ip')).toBe(true);
    releaseUploadAttempt('shared-ip');
    expect(reserveUploadAttempt('shared-ip')).toBe(true);
    expect(reserveUploadAttempt('shared-ip')).toBe(false);
  });

  it('forgets clients whose window expired', () => {
    const start = Date.now();
    for (let i = 0; i < 20; i++) {
      reserveUploadAttempt(`client-${i}`, start);
    }
    expect(trackedUploadClientsForTests()).toBe(20);
    reserveUploadAttempt('late-client', start + FAILED_UPLOAD_WINDOW_MS + 1);
    expect(trackedUploadClientsForTests()).toBe(1);
  });

  it.each(['', 'abc123def456', 'your-upload-key'])(
    'refuses uploads when UPLOAD_KEY is %p',
    async (configuredKey) => {
      process.env.UPLOAD_KEY = configuredKey;
      mockFormWithKey(configuredKey);
      const res = await postUpload();
      expect(res._getStatusCode()).toBe(503);
      expect(StorageFactory.getStorage).not.toHaveBeenCalled();
    }
  );

  it('should return 405 for non-POST requests', async () => {
    const { req, res } = createMocks({ method: 'GET' });
    await uploadHandler(req, res);
    expect(res._getStatusCode()).toBe(405);
    expect(JSON.parse(res._getData())).toMatchSnapshot();
  });

  it('should handle file upload successfully', async () => {
    // Mock form data
    const mockForm = {
      parse: jest.fn().mockResolvedValue([
        {
          uploadKey: [process.env.UPLOAD_KEY],
          runtimeVersion: ['1.0.0'],
          commitHash: ['abc123'],
          commitMessage: ['Test commit message'],
        },
        {
          file: [{ filepath: 'test.zip' }],
        },
      ]),
    };
    (formidable as unknown as jest.Mock).mockReturnValue(mockForm);

    // Mock file system
    const mockFileContent = Buffer.from('test file content');
    jest.spyOn(fs, 'readFileSync').mockReturnValue(mockFileContent);

    // Mock AdmZip
    const mockZipFolder = {} as AdmZip;
    (AdmZip as unknown as jest.Mock).mockImplementation(() => mockZipFolder);

    // Mock ZipHelper
    const mockMetadataContent = Buffer.from('{"version":"1.0.0"}');
    (ZipHelper.getFileFromZip as jest.Mock).mockResolvedValue(mockMetadataContent);

    // Mock HashHelper
    const mockHash = 'abcdef1234567890abcdef1234567890';
    const mockUpdateId = 'abcdef12-3456-7890-abcd-ef1234567890';
    (HashHelper.createHash as jest.Mock).mockReturnValue(mockHash);
    (HashHelper.convertSHA256HashToUUID as jest.Mock).mockReturnValue(mockUpdateId);

    // Mock storage and database
    const mockStorage = {
      uploadFile: jest.fn().mockResolvedValue('updates/1.0.0/timestamp.zip'),
    };
    const mockDatabase = {
      createRelease: jest.fn().mockResolvedValue(true),
    };
    (StorageFactory.getStorage as jest.Mock).mockReturnValue(mockStorage);
    (DatabaseFactory.getDatabase as jest.Mock).mockReturnValue(mockDatabase);

    // Execute test
    const { req, res } = createMocks({ method: 'POST' });
    await uploadHandler(req, res);

    // Verify results
    expect(res._getStatusCode()).toBe(200);
    expect(JSON.parse(res._getData())).toMatchSnapshot();

    // Verify all mocks were called correctly
    expect(mockStorage.uploadFile).toHaveBeenCalled();
    expect(mockDatabase.createRelease).toHaveBeenCalledWith({
      path: 'updates/1.0.0/timestamp.zip',
      runtimeVersion: '1.0.0',
      timestamp: expect.any(String),
      commitHash: 'abc123',
      commitMessage: 'Test commit message',
      updateId: mockUpdateId,
    });
    expect(ZipHelper.getFileFromZip).toHaveBeenCalledWith(mockZipFolder, 'metadata.json');
    expect(HashHelper.createHash).toHaveBeenCalledWith(mockMetadataContent, 'sha256', 'hex');
    expect(HashHelper.convertSHA256HashToUUID).toHaveBeenCalledWith(mockHash);
  });

  it('should return 400 for missing required fields', async () => {
    const mockForm = {
      parse: jest.fn().mockResolvedValue([{}, {}]),
    };

    (formidable as unknown as jest.Mock).mockReturnValue(mockForm);

    const { req, res } = createMocks({ method: 'POST' });
    await uploadHandler(req, res);

    expect(res._getStatusCode()).toBe(400);
    expect(JSON.parse(res._getData())).toMatchSnapshot();
  });
});
