// The items already carry their favorite status. Avoid building a slug list
// and linearly searching it for every item in large libraries.
export function filterFavorites<T extends {favorite?: boolean | null}>(items: T[], enabled: boolean): T[] {
  return enabled ? items.filter(item => item.favorite) : items;
}
