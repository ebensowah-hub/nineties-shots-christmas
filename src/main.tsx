import {Component, StrictMode, type ErrorInfo, type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

declare global {
  interface Window {
    __ninetiesShowBootFailure?: (message: string) => void;
  }
}

type BoundaryProps = {children: ReactNode};
type BoundaryState = {hasError: boolean};

class StartupErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  declare props: Readonly<BoundaryProps>;
  state: BoundaryState = {hasError: false};

  static getDerivedStateFromError(): BoundaryState {
    return {hasError: true};
  }

  componentDidMount() {
    const root = document.getElementById('root');
    root?.setAttribute('data-app-mounted', 'true');
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Keep the public message useful without exposing internal stack traces.
  }

  render() {
    if (this.state.hasError) {
      return (
        <main style={{minHeight: '100vh', background: '#080808', color: '#f4f4f5', display: 'grid', placeItems: 'center', padding: 32, textAlign: 'center', fontFamily: 'Arial, sans-serif'}}>
          <div>
            <p style={{letterSpacing: '.18em', fontSize: 12}}>NINETIES SHOTS</p>
            <h1 style={{fontSize: 24, fontWeight: 500}}>The page encountered an error</h1>
            <p style={{color: '#aaa', fontSize: 14, lineHeight: 1.6}}>Refresh the page. If the problem continues, contact the website team.</p>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  window.__ninetiesShowBootFailure?.('The page is missing its application mount point.');
} else {
  try {
    createRoot(rootElement).render(
      <StrictMode>
        <StartupErrorBoundary>
          <App />
        </StartupErrorBoundary>
      </StrictMode>,
    );
  } catch {
    window.__ninetiesShowBootFailure?.('The application could not initialize. Refresh the page; if it continues, share this message with support.');
  }
}
