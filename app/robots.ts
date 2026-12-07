import type { MetadataRoute } from 'next';
import { site } from '@/lib/config/site';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      // /informe/ and /opinion/ answer 404 without a token anyway; this
      // keeps a crawler that was handed one from even asking.
      { userAgent: '*', allow: '/', disallow: ['/api/', '/admin/', '/informe/', '/opinion/'] },
    ],
    sitemap: `${site.url}/sitemap.xml`,
    host: site.url,
  };
}
