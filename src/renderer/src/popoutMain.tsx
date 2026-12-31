import React from 'react';
import ReactDOM from 'react-dom/client';
import { PopoutBar } from './components/PopoutBar';
import './styles.css';

const params = new URLSearchParams(window.location.search);
const accountId = params.get('accountId') || '';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PopoutBar accountId={accountId} />
  </React.StrictMode>,
);
