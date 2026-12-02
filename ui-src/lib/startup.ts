export type ListKind = 'clips' | 'images' | 'playlists';
export type ListErrors = Partial<Record<ListKind, string>>;

export function listErrorMessage(errors: ListErrors): string | null {
  return Object.entries(errors).map(([kind, error]) => `${kind}: ${error}`).join('; ') || null;
}

export function clearListError(errors: ListErrors, kind: ListKind): ListErrors {
  if (!(kind in errors)) return errors;
  const next = {...errors};
  delete next[kind];
  return next;
}

export async function retryFailedLists<T>(kinds: ListKind[], options: {
  clips: () => Promise<T[] | null>;
  images: () => Promise<T[] | null>;
  playlists: () => Promise<T[] | null>;
  onList: (kind: ListKind, list: T[]) => void;
  onError: (kind: ListKind, error: Error) => void;
}): Promise<void> {
  await Promise.all(kinds.map(async kind => {
    try {
      const list = await options[kind]();
      if (list !== null) options.onList(kind, list);
    } catch (error) {
      options.onError(kind, error instanceof Error ? error : new Error(String(error)));
    }
  }));
}

/** Start all requests together, but let the shell open without waiting for the library. */
export async function loadInitialState<C, S, Clip, Image, Playlist>(options: {
  config: () => Promise<C>;
  status: () => Promise<S>;
  clips: () => Promise<Clip[] | null>;
  images: () => Promise<Image[] | null>;
  playlists: () => Promise<Playlist[] | null>;
  onReady: (config: C, status: S) => void;
  onList: (kind: ListKind, list: Clip[] | Image[] | Playlist[]) => void;
  onError: (kind: ListKind | 'shell', error: Error) => void;
}): Promise<void> {
  const shell = Promise.all([options.config(), options.status()])
    .then(([config, status]) => options.onReady(config, status))
    .catch(error => options.onError('shell', error));
  const lists = (['clips', 'images', 'playlists'] as const).map(async kind => {
    try {
      const list = await options[kind]();
      if (list !== null) options.onList(kind, list);
    } catch (error) {
      options.onError(kind, error instanceof Error ? error : new Error(String(error)));
    }
  });
  await Promise.all([shell, ...lists]);
}
