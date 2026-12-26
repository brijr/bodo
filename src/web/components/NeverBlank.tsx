import React from "react";
import { forgetCachedState } from "../stateCache";
import { Button } from "./ui/button";

/** Shows the board afresh if the saved one can't be shown, and says so if that doesn't work either. */
export class NeverBlank extends React.Component<{ children: React.ReactNode }, { broken: boolean }> {
  state = { broken: false };
  private triedAgain = false;

  static getDerivedStateFromError() {
    return { broken: true };
  }

  componentDidCatch() {
    if (this.triedAgain) return;
    this.triedAgain = true;
    forgetCachedState();
    this.setState({ broken: false });
  }

  render() {
    if (!this.state.broken) return this.props.children;
    return (
      <div role="alert" className="mx-auto max-w-[680px] px-5 pt-[calc(4.5rem+env(safe-area-inset-top,0px))]">
        <p className="text-[20px] leading-7 font-semibold">Something went wrong</p>
        <p className="mt-1 mb-4 text-[15px] text-muted-foreground">Bodo couldn’t show the board.</p>
        <Button onClick={() => location.reload()}>Try again</Button>
      </div>
    );
  }
}
