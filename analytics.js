// Visitor statistics with PostHog (EU Cloud, Frankfurt). Loaded after vendor/posthog/posthog.js, a copy of
// posthog-js's array.no-external.js served from this site, so no script is loaded from another company.
// Cookieless: nothing is stored on the visitor's device, so no consent banner is needed (ePrivacy Art. 5(3)).
// PostHog counts unique visitors with a salted hash of IP address and browser that changes daily; the IP address
// itself is discarded (project setting). No session recording, surveys, heatmaps or feature flags.
// Query strings and fragments are cut from every URL sent: they can carry pairing codes, grants or search terms.
// Fields that together fingerprint a browser (full user agent, screen and window size, time zone, OS version) are dropped,
// and PostHog's IP-to-location lookup is turned off. anysdui.dev/privacy.html describes what is sent; change both together.
// Visitors who send Do Not Track or Global Privacy Control are not counted. Local development is not counted.
(function () {
  var autocapture = true; // clicks on links and buttons, with their text; never the values typed into fields
  if (!window.posthog || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return;
  if (navigator.globalPrivacyControl) return;
  function cut(v) { return typeof v === 'string' && /^https?:/.test(v) ? v.split(/[?#]/)[0] : v; }
  var dropped = ['$raw_user_agent', '$os_version', '$screen_height', '$screen_width', '$viewport_height', '$viewport_width',
    '$timezone', '$timezone_offset'];
  function clean(props) { for (var k in props) props[k] = cut(props[k]); dropped.forEach(function (k) { delete props[k]; }); }
  window.posthog.init('phc_xVCDm4rvniH7qXqxQV9onmFxBjLZnYe9jnj3jNA78vbY', {
    api_host: 'https://eu.i.posthog.com',
    cookieless_mode: 'always',
    capture_pageview: 'history_change', // also counts in-page navigation (docs' instant loading, Studio)
    respect_dnt: true,
    autocapture: autocapture,
    rageclick: autocapture,
    capture_heatmaps: false,
    capture_dead_clicks: false,
    capture_exceptions: false,
    disable_session_recording: true,
    disable_surveys: true,
    disable_product_tours: true,
    disable_web_experiments: true,
    advanced_disable_flags: true,
    disable_external_dependency_loading: true,
    before_send: function (event) {
      if (event) [event.properties, event.$set, event.$set_once].forEach(function (p) { if (p) clean(p); });
      if (event && event.properties) event.properties.$geoip_disable = true;
      return event;
    }
  });
})();
