/** One pause/cooldown for all thumbnail retry controllers in a gallery. */
export class ThumbnailPause {
  private blocked = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<() => void>();

  getSnapshot = (): boolean => this.blocked;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setPaused(paused: boolean): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (paused) this.publish(true);
    else if (this.blocked) this.timer = setTimeout(() => this.publish(false), 250);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.listeners.clear();
  }

  private publish(value: boolean): void {
    if (value === this.blocked) return;
    this.blocked = value;
    this.listeners.forEach(listener => listener());
  }
}
