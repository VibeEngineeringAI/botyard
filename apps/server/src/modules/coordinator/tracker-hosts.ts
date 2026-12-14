/**
 * Ad, analytics and tracker hosts the guest's Chromium never resolves: each host and every
 * subdomain of it fail DNS inside Chromium (`--host-resolver-rules`, see kernel-child.ts), so
 * blocking them needs no CDP Network domain and its per-request events.
 *
 * Converted from the earlier CDP URL patterns (`*doubleclick.net*` and so on). Those matched the
 * text anywhere in a URL; these match the host and its subdomains. The Datadog intake hosts are
 * listed by name because they are not subdomains of datadoghq.com but did match its pattern.
 */
export const BLOCKED_TRACKER_HOSTS: readonly string[] = [
  "googletagmanager.com",
  "google-analytics.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "connect.facebook.net",
  "cdn.segment.com",
  "hotjar.com",
  "intercom.io",
  "sentry.io",
  "datadoghq.com",
  "browser-intake-datadoghq.com",
  "browser-intake-us3-datadoghq.com",
  "browser-intake-us5-datadoghq.com",
  "browser-intake-ap1-datadoghq.com",
  "clarity.ms",
  "amplitude.com",
  "mixpanel.com",
  "fullstory.com",
  "newrelic.com",
  "nr-data.net",
  "scorecardresearch.com",
  "quantserve.com",
  "adnxs.com",
  "criteo.com",
  "outbrain.com",
  "taboola.com",
];

/**
 * The value of Chromium's `--host-resolver-rules` that blocks every host above and its
 * subdomains. Every pattern ends in one of these exact domains, so no other host is affected.
 * The hosts are plain lowercase DNS names, so the value is safe inside double quotes in sh.
 */
export const trackerHostResolverRules = BLOCKED_TRACKER_HOSTS
  .flatMap(host => [`MAP ${host} ~NOTFOUND`, `MAP *.${host} ~NOTFOUND`])
  .join(", ");
