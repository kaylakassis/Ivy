// One line under a public form (booking, contact, sign-up to a list,
// checkout details): that continuing means agreeing to Ivy's Terms of
// Service, who receives what the person types, and where the privacy
// policy is. The business that owns the page is the one collecting the
// details; Ivy handles them on its behalf.
//
// The Terms (section 35, Client Terms) say a client agrees "after being
// presented with these Terms" when they book, pay, sign, send a message or
// create a login. This line is where they are presented. TermsNote is the
// same sentence for pages where nothing is typed (paying an invoice,
// accepting a quote, signing a document, leaving a review).
//
// The links are absolute because these forms also run on a business's own
// domain and inside an embed on someone else's site.
export const PRIVACY_URL = 'https://www.joinivy.ai/privacy';
export const TERMS_URL = 'https://www.joinivy.ai/terms';

const linkStyle = { color: 'inherit', textDecoration: 'underline' };
const base = (color, style) => ({ margin: 0, fontSize: 12, lineHeight: 1.5, color: color || 'var(--muted, #5F6B67)', ...style });

function Agree() {
  return (
    <>By continuing, you agree to Ivy&apos;s{' '}
      <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" style={linkStyle} data-terms-link>Terms of Service</a>.</>
  );
}
function PrivacyLink() {
  return <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" style={linkStyle}>Privacy Policy</a>;
}

export default function PrivacyNote({ business, color, style }) {
  const who = business && String(business).trim() ? String(business).trim() : 'this business';
  return (
    <p data-privacy-note style={base(color, style)}>
      <Agree/>{' '}Your details are shared with {who} and handled by Ivy on their behalf. See the{' '}
      <PrivacyLink/>.
    </p>
  );
}

export function TermsNote({ color, style }) {
  return (
    <p data-terms-note style={base(color, style)}>
      <Agree/>{' '}See the <PrivacyLink/>.
    </p>
  );
}
