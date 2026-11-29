// Shared layout for /privacy and /terms. Plain prose, public, no auth.
// Renderable while logged out - used during signup flow + accessible from
// the footer of every auth page.
import React from 'react';
import { Link } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import { useTweaks } from '../../lib/tweaks.js';
import { usePageMeta, siteUrl } from '../../lib/pageMeta.js';

// `path` + `description` give the page its own <title>, description and
// canonical (the legal pages are public and pre-rendered for crawlers).
export default function LegalPage({ title, lastUpdated, effectiveDate, path, description, children }) {
  const [tweaks] = useTweaks();
  usePageMeta({
    title: `${title} | Ivy`,
    description: description || `${title} for Ivy, last updated ${lastUpdated}.`,
    canonical: path ? siteUrl(path) : undefined,
  });
  return (
    <div className={`app-root dir-${tweaks.direction}`}
      style={{ minHeight: '100vh', padding: '40px 24px 80px', background: 'var(--page)' }}>
      <div style={{ maxWidth: 720, margin: '0 auto' }}>
        <Link to="/" style={{
          display: 'inline-flex', alignItems: 'center', gap: 8, marginBottom: 24,
          color: 'var(--muted)', fontSize: 13, textDecoration: 'none',
        }}>
          <Icons.Arrow size={13} sw={2} style={{ transform: 'rotate(180deg)' }}/> Back
        </Link>

        <h1 className="page-title" style={{ margin: 0, fontSize: 32 }}>{title}</h1>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>
          Last updated: {lastUpdated}
          {effectiveDate && <><br/>Effective date: {effectiveDate}</>}
        </div>

        <div style={{
          marginTop: 28, fontSize: 14.5, lineHeight: 1.65, color: 'var(--fg-2)',
        }}>
          {children}
        </div>

        <div style={{
          marginTop: 48, paddingTop: 24, borderTop: '1px solid var(--border)',
          fontSize: 12, color: 'var(--muted)', display: 'flex', gap: 14,
        }}>
          <Link to="/signin" style={{ color: 'inherit', textDecoration: 'none' }}>Sign in</Link>
          <Link to="/signup" style={{ color: 'inherit', textDecoration: 'none' }}>Create account</Link>
          <Link to="/privacy" style={{ color: 'inherit', textDecoration: 'none' }}>Privacy</Link>
          <Link to="/terms" style={{ color: 'inherit', textDecoration: 'none' }}>Terms of Service</Link>
          <Link to="/accessibility" style={{ color: 'inherit', textDecoration: 'none' }}>Accessibility</Link>
          <Link to="/copyright" style={{ color: 'inherit', textDecoration: 'none' }}>Copyright</Link>
        </div>
      </div>
    </div>
  );
}

export function H2({ children }) {
  return (
    <h2 style={{
      fontSize: 18, fontWeight: 600, marginTop: 28, marginBottom: 10, color: 'var(--fg)',
    }}>{children}</h2>
  );
}

export function H3({ children }) {
  return (
    <h3 style={{
      fontSize: 15, fontWeight: 600, marginTop: 20, marginBottom: 6, color: 'var(--fg)',
    }}>{children}</h3>
  );
}

export function P({ children }) {
  return <p style={{ margin: '8px 0' }}>{children}</p>;
}

// A table that stays readable on a phone: it keeps a workable width and
// scrolls sideways inside its own box instead of pushing the page wider.
export function Table({ children }) {
  return (
    <div className="legal-table" role="region" aria-label="Table" tabIndex={0}
      style={{ overflowX: 'auto', margin: '12px 0', border: '1px solid var(--border)', borderRadius: 10 }}>
      <style>{`
        .legal-table table { border-collapse: collapse; width: 100%; min-width: 620px; font-size: 13.5px; line-height: 1.5; }
        .legal-table th, .legal-table td { text-align: left; vertical-align: top; padding: 10px 12px; border-bottom: 1px solid var(--border); border-right: 1px solid var(--border); }
        .legal-table th:last-child, .legal-table td:last-child { border-right: 0; }
        .legal-table tbody tr:last-child td { border-bottom: 0; }
        .legal-table th { background: var(--surface-2); color: var(--fg); font-weight: 600; }
      `}</style>
      <table>{children}</table>
    </div>
  );
}

export function UL({ children }) {
  return <ul style={{ margin: '8px 0 8px 18px', padding: 0 }}>{children}</ul>;
}
