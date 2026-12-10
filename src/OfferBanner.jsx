import { useEffect, useState } from "react";

/*
  Limited-time holiday offer banner.
  Shown through Dec 31, 2026, 11:59:59 PM America/Chicago (CST, UTC-6),
  and hidden automatically from Jan 1, 2027, 12:00 AM CT onward.
  The check uses an absolute timestamp, so it is correct in any visitor time zone.
*/
const OFFER_ENDS_AT = Date.parse("2027-01-01T00:00:00-06:00");

function isOfferActive(now = Date.now()) {
  return now < OFFER_ENDS_AT;
}

export default function OfferBanner() {
  const [active, setActive] = useState(() => isOfferActive());

  useEffect(() => {
    if (!active) return undefined;
    // Hide it live if the page stays open past the cutoff (max setTimeout is ~24.8 days).
    const delay = Math.min(Math.max(OFFER_ENDS_AT - Date.now(), 0), 2 ** 31 - 1);
    const id = setTimeout(() => {
      if (!isOfferActive()) setActive(false);
    }, delay);
    return () => clearTimeout(id);
  }, [active]);

  if (!active) return null;

  return (
    <div className="offer-banner no-print" role="region" aria-label="Limited-time offer">
      <p>
        <strong>Holiday offer:</strong> $300 setup fee waived for signups before Jan 1, 2027. First month still due.
      </p>
    </div>
  );
}
