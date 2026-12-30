import { HttpClient, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { ResumableUploadSession } from './resumable-upload.service';

describe('ResumableUploadSession R2 multipart', () => {
  const apiBaseUrl = '/api';
  const resourcePath = '/r2/sessions/123e4567-e89b-42d3-a456-426614174000';
  let http: HttpTestingController;
  let session: ResumableUploadSession;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
    session = new ResumableUploadSession(TestBed.inject(HttpClient), {
      apiBaseUrl,
      sessionId: '123e4567-e89b-42d3-a456-426614174000',
      resourcePath,
      authorizationToken: 'test-token',
      directMultipart: true,
      file: new File([new Uint8Array(64)], 'review.mp4', { type: 'video/mp4' }),
    });
  });

  afterEach(() => http.verify());

  it('retries a failed part and completes once it is acknowledged', fakeAsync(() => {
    let result: unknown;
    void session.start().then((value) => (result = value));
    http.expectOne(`${apiBaseUrl}${resourcePath}/upload/init`).flush({
      upload_id: 'upload-1',
      chunk_size: 64,
      total_chunks: 1,
    });
    flushMicrotasks();
    http.expectOne(`${apiBaseUrl}${resourcePath}/upload/upload-1/parts`).flush({ parts: [] });
    flushMicrotasks();

    http.expectOne(`${apiBaseUrl}${resourcePath}/upload/sign-part`).flush({
      url: 'https://r2.example/signed-part',
    });
    flushMicrotasks();
    http.expectOne('https://r2.example/signed-part').flush(
      { error: 'temporary failure' },
      { status: 500, statusText: 'Temporary failure' }
    );
    flushMicrotasks();
    tick(300);
    flushMicrotasks();

    http.expectOne(`${apiBaseUrl}${resourcePath}/upload/sign-part`).flush({
      url: 'https://r2.example/signed-part-retry',
    });
    flushMicrotasks();
    http.expectOne('https://r2.example/signed-part-retry').flush('uploaded', {
      headers: { ETag: '"part-etag"' },
    });
    flushMicrotasks();
    http.expectOne(`${apiBaseUrl}${resourcePath}/upload/complete`).flush({
      filename: 'review.mp4',
      url: 'r2://vodly-videos/owners/user/review.mp4',
      video_url: 'r2://vodly-videos/owners/user/review.mp4',
      storage_provider: 'cloudflare_r2',
    });
    flushMicrotasks();

    expect(session.status).toBe('completed');
    expect(result).toEqual(jasmine.objectContaining({ storage_provider: 'cloudflare_r2' }));
  }));

  it('aborts the server multipart upload when cancelled in flight', fakeAsync(() => {
    void session.start();
    http.expectOne(`${apiBaseUrl}${resourcePath}/upload/init`).flush({
      upload_id: 'upload-2',
      chunk_size: 64,
      total_chunks: 1,
    });
    flushMicrotasks();
    http.expectOne(`${apiBaseUrl}${resourcePath}/upload/upload-2/parts`).flush({ parts: [] });
    flushMicrotasks();
    http.expectOne(`${apiBaseUrl}${resourcePath}/upload/sign-part`).flush({
      url: 'https://r2.example/signed-part',
    });
    flushMicrotasks();
    http.expectOne('https://r2.example/signed-part');

    let cancelResolved = false;
    void session.cancel().then(() => (cancelResolved = true));
    http.expectOne({
      url: `${apiBaseUrl}${resourcePath}/upload/upload-2`,
      method: 'DELETE',
    }).flush({ ok: true });
    flushMicrotasks();

    expect(cancelResolved).toBeTrue();
    expect(session.status).toBe('cancelled');
    http.expectNone(`${apiBaseUrl}${resourcePath}/upload/complete`);
  }));
});
