import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import './styles.css';
import './services.css';
import './projects.css';
import './files.css';
import './changes.css';
import './select.css';

const root = document.getElementById('root');
if (!root) throw new Error('缺少页面挂载点');
createRoot(root).render(<App />);
