import React from "react";

export class ErrorBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="state-card" role="alert">
        <p>侧栏显示遇到问题，请重新加载。</p>
        <button className="btn" type="button" onClick={() => window.location.reload()}>
          重新加载
        </button>
      </main>
    );
  }
}
