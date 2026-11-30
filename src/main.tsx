import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, NavLink, Routes, Route } from 'react-router-dom';

import { TodayView } from './views/TodayView.tsx';
import { PastDigestsView } from './views/PastDigestsView.tsx';
import { LibraryView } from './views/LibraryView.tsx';
import { TriageView } from './views/TriageView.tsx';
import { TalkView } from './views/TalkView.tsx';
import { DrillView } from './views/DrillView.tsx';
import { TrendsView } from './views/TrendsView.tsx';
import './styles.css';

const client = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 5_000, refetchOnWindowFocus: true },
  },
});

function App() {
  return (
    <div className="page">
      <nav className="page__nav">
        <span className="page__brand">Resurface</span>
        <NavLink to="/" end>Today</NavLink>
        <NavLink to="/past">Past</NavLink>
        <NavLink to="/talk">Talk</NavLink>
        <NavLink to="/drill">Drill</NavLink>
        <NavLink to="/triage">Triage</NavLink>
        <NavLink to="/library">Library</NavLink>
        <NavLink to="/trends">Trends</NavLink>
      </nav>
      <div className="page__body">
        <Routes>
          <Route path="/" element={<TodayView />} />
          <Route path="/past" element={<PastDigestsView />} />
          <Route path="/talk" element={<TalkView />} />
          <Route path="/drill" element={<DrillView />} />
          <Route path="/triage" element={<TriageView />} />
          <Route path="/library" element={<LibraryView />} />
          <Route path="/trends" element={<TrendsView />} />
        </Routes>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
