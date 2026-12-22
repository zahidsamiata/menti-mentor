/**
 * Reddedilen kurumun adresini (slug) serbest bırakmak için yazılan yer tutucu. `slug` tekildir;
 * alt çizgi kayıt şemasında yasak olduğundan başvurularla çakışmaz.
 */
export function releasedTenantSlug(slug: string, now: number = Date.now()): string {
  return `__rej_${slug}_${now}`;
}
