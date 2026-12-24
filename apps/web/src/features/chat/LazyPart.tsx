/**
 * A part of a page whose code loads on first use (a `lazyPage` from app/routeLoading.ts). While it
 * loads the fallback holds its place; if its code cannot be fetched, only this part says so and offers
 * to try again, instead of the whole page giving way to the route's error screen. Any other error is
 * passed on to the boundary above.
 */
import { Component, Suspense, type ReactNode } from "react";
import { isPageLoadError, type PageLoadError } from "../../app/routeLoading.ts";
import { Icon } from "../../ui/index.ts";

interface Props {
  /** What the part is, in a sentence: "The browser view". */
  what: string;
  fallback: ReactNode;
  children: ReactNode;
}

interface State {
  failure?: PageLoadError;
  /** Not a chunk that failed to load: rethrown in render so the next boundary up handles it. */
  crash?: { error: unknown };
  retrying: boolean;
}

export class LazyPart extends Component<Props, State> {
  override state: State = { retrying: false };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return isPageLoadError(error) ? { failure: error } : { crash: { error } };
  }

  retry = () => {
    const failure = this.state.failure;
    if (!failure) return;
    this.setState({ retrying: true });
    failure.retry().then(
      () => this.setState({ failure: undefined, retrying: false }),
      (error: unknown) => this.setState(isPageLoadError(error) ? { failure: error, retrying: false } : { crash: { error }, retrying: false }),
    );
  };

  override render() {
    const { crash, failure, retrying } = this.state;
    if (crash) throw crash.error;
    if (!failure) return <Suspense fallback={this.props.fallback}>{this.props.children}</Suspense>;
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 rounded-panel border border-line bg-surface px-3 py-2 text-[13px]">
        <Icon.Alert size={16} className="shrink-0 text-danger" />
        <span className="min-w-0 flex-1">{this.props.what} couldn't be loaded. Check your connection.</span>
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-[13px] font-medium text-accent hover:underline disabled:opacity-60"
          disabled={retrying}
          onClick={this.retry}
        >
          Try again
        </button>
      </div>
    );
  }
}
