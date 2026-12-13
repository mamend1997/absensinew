import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import CustomTooltipLayer from '../../school-portal/src/components/CustomTooltipLayer';
import './style.css';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
    <CustomTooltipLayer />
  </React.StrictMode>,
);
