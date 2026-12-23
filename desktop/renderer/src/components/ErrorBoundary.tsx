import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "../../../shared/i18n/index.js";

export interface ErrorBoundaryProps {
  fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error("ErrorBoundary caught an error:", error, errorInfo);
  }

  reset = (): void => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    if (this.state.error) {
      if (typeof this.props.fallback === "function") {
        return this.props.fallback(this.state.error, this.reset);
      }
      return (
        this.props.fallback ?? (
          <div role="alert" className="error-boundary-fallback">
            <p>{t("渲染出现异常：{{message}}", { message: this.state.error.message })}</p>
            <button type="button" onClick={this.reset}>{t("重试")}</button>
          </div>
        )
      );
    }
    return this.props.children;
  }
}
