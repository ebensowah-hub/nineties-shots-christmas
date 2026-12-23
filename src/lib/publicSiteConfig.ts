import { SiteConfig, SocialLink } from '../types';
import { siteConfig } from '../data/siteConfig';

/**
 * The admin API stores contact fields at the top level, while public UI
 * components consume the nested SiteConfig shape. Normalize both shapes here
 * so the database-backed configuration is the single public source of truth.
 */
export function normalizePublicSiteConfig(raw: unknown): SiteConfig {
  if (!raw || typeof raw !== 'object') return siteConfig;

  const value = raw as Record<string, unknown>;
  const nestedContact =
    value.contact && typeof value.contact === 'object'
      ? (value.contact as Record<string, unknown>)
      : {};

  const pickString = (candidate: unknown, fallback: string): string =>
    typeof candidate === 'string' && candidate.trim() ? candidate.trim() : fallback;

  const socials = Array.isArray(value.socials)
    ? (value.socials.filter((item): item is SocialLink => {
        if (!item || typeof item !== 'object') return false;
        const social = item as Record<string, unknown>;
        return typeof social.platform === 'string'
          && typeof social.label === 'string'
          && typeof social.url === 'string';
      }) as SocialLink[])
    : siteConfig.socials;

  return {
    ...siteConfig,
    brandName: pickString(value.brandName, siteConfig.brandName),
    tagline: pickString(value.tagline, siteConfig.tagline),
    contact: {
      ...siteConfig.contact,
      email: pickString(value.email ?? nestedContact.email, siteConfig.contact.email),
      phone: pickString(value.phone ?? nestedContact.phone, siteConfig.contact.phone || ''),
      whatsappNumber: pickString(
        value.whatsappNumber ?? nestedContact.whatsappNumber,
        siteConfig.contact.whatsappNumber
      ),
      whatsappDefaultMessage: pickString(
        value.whatsappDefaultMessage ?? nestedContact.whatsappDefaultMessage,
        siteConfig.contact.whatsappDefaultMessage
      ),
      location: pickString(value.location ?? nestedContact.location, siteConfig.contact.location),
      availabilityNotice: pickString(
        value.availabilityNotice ?? nestedContact.availabilityNotice,
        siteConfig.contact.availabilityNotice
      )
    },
    socials: socials.length ? socials : siteConfig.socials
  };
}
