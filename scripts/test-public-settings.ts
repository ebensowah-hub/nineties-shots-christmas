import assert from 'node:assert/strict';
import { siteConfig } from '../src/data/siteConfig';
import { normalizePublicSiteConfig } from '../src/lib/publicSiteConfig';

const adminPayload = {
  email: 'studio@example.com',
  phone: '+233200000000',
  whatsappNumber: '+233200000000',
  whatsappDefaultMessage: 'Hello studio',
  location: 'Accra, Ghana',
  availabilityNotice: 'Bookings open',
  socials: [
    { platform: 'instagram', label: 'Instagram', url: 'https://instagram.com/newstudio' },
    { platform: 'tiktok', label: 'TikTok', url: 'https://tiktok.com/@newstudio' }
  ]
};

const normalized = normalizePublicSiteConfig(adminPayload);
assert.equal(normalized.contact.email, 'studio@example.com');
assert.equal(normalized.contact.phone, '+233200000000');
assert.equal(normalized.contact.whatsappNumber, '+233200000000');
assert.equal(normalized.contact.whatsappDefaultMessage, 'Hello studio');
assert.equal(normalized.contact.location, 'Accra, Ghana');
assert.equal(normalized.contact.availabilityNotice, 'Bookings open');
assert.deepEqual(normalized.socials, adminPayload.socials);

// Missing fields retain the authored static defaults.
const fallback = normalizePublicSiteConfig({ email: 'new@example.com' });
assert.equal(fallback.contact.email, 'new@example.com');
assert.equal(fallback.contact.location, siteConfig.contact.location);
assert.deepEqual(fallback.socials, siteConfig.socials);

// Explicitly cleared fields remain cleared instead of resurrecting stale defaults.
const cleared = normalizePublicSiteConfig({ email: '', socials: [] });
assert.equal(cleared.contact.email, '');
assert.deepEqual(cleared.socials, []);

// Nested SiteConfig-shaped values remain supported as well.
const nested = normalizePublicSiteConfig({
  contact: { email: 'nested@example.com', location: 'Kumasi' }
});
assert.equal(nested.contact.email, 'nested@example.com');
assert.equal(nested.contact.location, 'Kumasi');

console.log('Public settings normalization tests passed.');
