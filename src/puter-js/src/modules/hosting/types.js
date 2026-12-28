// Shapes shared across the `puter.hosting` operations. JSDoc-only; no runtime exports.

/**
 * A subdomain hosted on Puter, containing its details.
 *
 * @typedef {Object} Subdomain
 * @property {string} uid Unique identifier of the subdomain.
 * @property {string} subdomain Name of the subdomain, i.e. the part before the main domain
 * (e.g. `example` in `example.puter.site`).
 * @property {import('../FSItem.js').FSItem | null} root_dir The root directory of the subdomain, where
 * its files are stored. `null` when it has no directory: none was given, or it was deleted.
 * @property {SiteCustomDomain[]} [custom_domains] The custom domains attached to the site, pending or
 * active. Missing when Puter couldn't look them up.
 */

/**
 * A custom domain as a {@link Subdomain} lists it.
 *
 * @typedef {Object} SiteCustomDomain
 * @property {string} uuid Unique identifier of the custom domain.
 * @property {string} hostname The domain, e.g. `www.example.com`.
 * @property {'pending' | 'active' | 'failed'} status `active` once DNS is set up and the
 * domain serves the site.
 */

/**
 * A DNS record the user sets at their DNS provider for a custom domain.
 *
 * @typedef {Object} CustomDomainRecord
 * @property {'CNAME' | 'TXT' | 'A'} type Record type.
 * @property {string} name Record name (host).
 * @property {string} value Record value.
 * @property {'routing' | 'ownership' | 'certificate' | 'redirect'} purpose What the record is
 * for. `redirect` is the A record that forwards a root domain to its `www.` hostname.
 * @property {boolean} required `true` for records the user has to set (routing and
 * ownership); certificate records only speed issuance up.
 */

/**
 * A domain the user owns, attached to one of their hosted sites.
 *
 * @typedef {Object} CustomDomain
 * @property {string} uuid Unique identifier of the custom domain.
 * @property {string} hostname The domain, e.g. `www.example.com`.
 * @property {string} site The subdomain it serves, e.g. `example` for `example.puter.site`.
 * @property {'pending' | 'active' | 'failed'} status `active` once DNS is set up and the
 * domain serves the site; `pending` until then.
 * @property {string | null} statusDetail Why the domain is not active yet, when known.
 * @property {boolean} isApex Whether the hostname is a root domain (`example.com`), which
 * some DNS providers can't point with a CNAME.
 * @property {CustomDomainRecord[]} records DNS records to set.
 * @property {number} createdAt When the domain was added, in milliseconds since the epoch.
 * @property {number | null} activatedAt When the domain went active, if it has.
 * @property {'route53' | 'godaddy' | 'other'} [dnsProvider] Who hosts the DNS of a root
 * domain, when Puter looked it up while adding it.
 * @property {string} [redirectFrom] The root domain forwarded to this `www.` hostname, when
 * the root domain couldn't be served directly.
 * @property {string} [previousSite] The subdomain the domain served before, when the user
 * moved it from another site in the [`attach()`](/Hosting/attach/) dialog.
 */

export {};
