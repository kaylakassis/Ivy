// Sample text a new section starts with (sections.js defaults): two example
// reviews, three example services with prices, and the "Write your story
// here" About text. They are there to show the layout. Published as they
// are, a visitor reads reviews from clients who do not exist and prices the
// business does not charge, so Publish lists what is still sample and asks
// first.
//
// An item counts as sample only while it is exactly what the default put
// there: once the owner changes the words (or the price), it is theirs.
import { SECTION_TYPES } from './sections.js';

const norm = (v) => String(v ?? '').trim();

function defaultsOf(type) {
  try { return SECTION_TYPES[type]?.default?.('') || {}; } catch { return {}; }
}

// [{ kind: 'reviews' | 'services' | 'about', text }] for the visible
// sections of every page (or of a single-page site).
export function findSampleContent(site) {
  const lists = Array.isArray(site?.pages) && site.pages.length > 0
    ? site.pages.map((p) => p?.sections || [])
    : [site?.sections || []];
  const sampleReviews = new Map((defaultsOf('testimonials').items || []).map((i) => [norm(i.text), i]));
  const sampleServices = new Map((defaultsOf('services').items || []).map((i) => [`${norm(i.name)}|${norm(i.price)}`, i]));
  const sampleAbout = norm(defaultsOf('about').body);

  const reviews = []; const services = []; let about = false;
  for (const sections of lists) {
    for (const s of Array.isArray(sections) ? sections : []) {
      if (!s || s.visible === false) continue;
      const d = s.data || {};
      if (s.type === 'testimonials') {
        for (const it of Array.isArray(d.items) ? d.items : []) {
          if (sampleReviews.has(norm(it?.text)) && !reviews.includes(norm(it?.name))) reviews.push(norm(it?.name));
        }
      } else if (s.type === 'services') {
        for (const it of Array.isArray(d.items) ? d.items : []) {
          const label = [norm(it?.name), norm(it?.price)].filter(Boolean).join(' ');
          if (sampleServices.has(`${norm(it?.name)}|${norm(it?.price)}`) && !services.includes(label)) services.push(label);
        }
      } else if (s.type === 'about') {
        if (sampleAbout && norm(d.body) === sampleAbout) about = true;
      }
    }
  }
  const found = [];
  if (reviews.length) found.push({ kind: 'reviews', text: `Example reviews, not from your clients: ${reviews.filter(Boolean).join(', ') || 'unnamed'}` });
  if (services.length) found.push({ kind: 'services', text: `Example services and prices: ${services.join(', ')}` });
  if (about) found.push({ kind: 'about', text: 'The About section still says "Write your story here"' });
  return found;
}
