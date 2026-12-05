// Minimal client for the bsport API (the same calls the bsport web app makes).
const API = 'https://api.production.bsport.io';

export const ERR_NOT_OPEN_YET = 2020; // returned by user_registration before the window opens
export const ERR_ALREADY_BOOKED = 5;   // this member is already in that class

export class Bsport {
  constructor({ companyId, label }) {
    this.companyId = String(companyId);
    this.label = label;
    this.token = null;
  }

  headers() {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      'accept-language': 'it-IT',
      'x-bsport-company-id': this.companyId,
      'x-timezone-name': 'Europe/Rome',
      ...(this.token ? { authorization: `Token ${this.token}` } : {}),
    };
  }

  /** Like req, but retries server errors (5xx), rate limits and network failures: bsport sometimes answers 502 for a moment. */
  async reqRetry(method, path, body, { tries = 4, ...o } = {}) {
    for (let i = 1; ; i++) {
      try { return await this.req(method, path, body, o); }
      catch (e) {
        const transient = !e.status || e.status >= 500 || e.status === 429;
        if (!transient || i >= tries) throw e;
        console.log(`  ${method} ${path.split('?')[0]} failed (${e.status || e.message}), retry ${i}/${tries - 1}`);
        await new Promise(r => setTimeout(r, 1000 * 2 ** (i - 1)));
      }
    }
  }

  async req(method, path, body, { timeoutMs = 15000 } = {}) {
    const res = await fetch(API + path, {
      method,
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok) {
      const err = new Error(`${method} ${path} -> HTTP ${res.status}: ${String(text).slice(0, 300)}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return { data, date: res.headers.get('date') };
  }

  async login(email, password) {
    const { data } = await this.reqRetry('POST', '/platform/v1/authentication/signin/with-login/', { email, password });
    if (!data?.token) throw new Error(`Login failed for ${this.label}`);
    this.token = data.token;
    const me = await this.reqRetry('GET', '/customer-data-platform/v1/member/me/');
    const ms = await this.reqRetry('GET', `/customer-data-platform/v1/membership/${this.companyId}/by_company/`);
    this.me = { ...me.data, memberId: ms.data.id, consumerId: ms.data.consumer };
    return this.me;
  }

  /** Classes between two dates (YYYY-MM-DD, inclusive), with booking-window info. */
  async offers(minDate, maxDate) {
    const q = new URLSearchParams({
      company: this.companyId, min_date: minDate, max_date: maxDate,
      with_booking_window: 'true', page_size: '500',
    });
    const out = [];
    let page = 1;
    for (;;) {
      q.set('page', String(page));
      const { data } = await this.reqRetry('GET', `/book/v1/offer/?${q}`);
      out.push(...(data.results || []));
      if (!data.next_page) break;
      page = data.next_page;
    }
    return out;
  }

  async offer(id) {
    const { data } = await this.req('GET', `/book/v1/offer/?id__in=${id}&ignore_manager_only=true`);
    return (data.results || data)[0];
  }


  /** The member's packs usable for this offer, best first (enabled, with an end date after the class). */
  async compatiblePacks(offer) {
    const { data } = await this.req('POST',
      '/buyable/v1/payment-pack/consumer-payment-pack/compatible_with_offer_unfiltered/?mine=true',
      { offer: offer.id });
    const day = offer.date_start.slice(0, 10);
    return (data || [])
      .filter(p => !p.disabled && !p.reverted)
      .filter(p => (!p.starting_date || p.starting_date <= day) && (!p.ending_date || p.ending_date >= day))
      .sort((a, b) => (a.ending_date || '').localeCompare(b.ending_date || ''));
  }

  /** One booking attempt. Returns { booked, errorCodes, ms }. */
  async register(offerId, packId) {
    const t0 = Date.now();
    let data;
    try {
      ({ data } = await this.req('POST', '/book/v1/offer/user_registration/?check_offer_unicity=true', {
      offers: [{ offer_id: offerId, extra_data: { spot_id: null, spot_name: null, booking_for_member: null } }],
      consumer_payment_pack: packId,
      waiting_list: [],
    }, { timeoutMs: 8000 }));
    } catch (e) {
      // bsport locks a class while it processes any registration for it; others get 499 / 85000.
      if (e.status === 499 || e.data?.error_code === 85000) return { booked: false, locked: true, errorCodes: [], ms: Date.now() - t0 };
      throw e;
    }
    const codes = (data.error_codes || []).filter(([id]) => id === offerId).map(([, c]) => c);
    return { booked: (data.offers_booked || []).includes(offerId), errorCodes: codes, raw: data, ms: Date.now() - t0 };
  }

  /** Upcoming (non-cancelled) bookings of this member. */
  async myUpcomingBookings() {
    const memberId = this.me?.memberId;
    const q = new URLSearchParams({
      member: String(memberId), page: '1', page_size: '50', mine_as_consumer: 'true',
      before_date_end: 'true', offer_is_workshop: 'false', ordering: 'offer__date_start',
    });
    const { data } = await this.req('GET', `/book/v1/booking/?${q}`);
    return (data.results || []).filter(b => b.booking_status_code !== 2 && !b.is_deleted);
  }

  async cancelBooking(bookingId) {
    const { data } = await this.req('POST', `/book/v1/booking/${bookingId}/cancel/`, { force_refund: true });
    return data;
  }

  /**
   * Estimates (server clock - local clock) in ms. The Date header only has 1 s resolution,
   * so we poll until the second ticks over: the tick is the exact .000 of the server second.
   */
  async clockOffsetMs() {
    let prev = null;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const sent = Date.now();
      const res = await fetch(API + '/platform/v0/saas/access_level', { method: 'GET', headers: this.headers() }).catch(() => null);
      const recv = Date.now();
      const d = res?.headers.get('date');
      if (!d) continue;
      const serverSec = Date.parse(d);
      if (prev !== null && serverSec > prev.serverSec) {
        // The server second ticked between the two requests' processing moments (~their midpoints).
        const tickLocal = ((prev.sent + prev.recv) / 2 + (sent + recv) / 2) / 2;
        return { offsetMs: Math.round(serverSec - tickLocal), rttMs: recv - sent };
      }
      prev = { serverSec, sent, recv };
      await new Promise(r => setTimeout(r, 40));
    }
    if (prev) return { offsetMs: Math.round(prev.serverSec + 500 - (prev.sent + prev.recv) / 2), rttMs: prev.recv - prev.sent, coarse: true };
    return { offsetMs: 0, rttMs: null, coarse: true };
  }
}
