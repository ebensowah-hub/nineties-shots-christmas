import assert from 'node:assert/strict';

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || 'demo-nineties-shots-finance';

assert.ok(
  emulatorHost,
  'FIRESTORE_EMULATOR_HOST is missing. Run this test inside firebase emulators:exec.'
);

const baseUrl = `http://${emulatorHost}/v1/projects/${projectId}/databases/(default)/documents`;
const probeCollection = `${baseUrl}/__firestore_rules_probe__`;

async function assertDenied(label: string, response: Response): Promise<void> {
  const body = await response.text();
  assert.ok(
    response.status === 401 || response.status === 403,
    `${label} should be denied by firestore.rules, but returned HTTP ${response.status}: ${body.slice(0, 500)}`
  );
}

const readResponse = await fetch(`${probeCollection}/unauthenticated-read`);
await assertDenied('Unauthenticated document read', readResponse);

const writeResponse = await fetch(`${probeCollection}?documentId=unauthenticated-write`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    fields: {
      probe: { stringValue: 'this write must be rejected' }
    }
  })
});
await assertDenied('Unauthenticated document write', writeResponse);

console.log('Firestore security rules emulator tests: 2 passed (unauthenticated read and write denied).');
