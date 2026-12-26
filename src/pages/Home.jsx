import React from 'react';
import { Code, Database, Layers, LayoutTemplate, Monitor, Bot, Terminal, Cpu } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

const CATEGORIES = [
  { title: 'Operating Systems', desc: 'OS Fundamentals, System Calls, Process Management & Virtual Memory', icon: <Monitor size={22} />, path: '/topic/OS/intro-to-os', filePath: '/content/OS/intro-to-os.md' },
  { title: 'Data Structures & Algorithms', desc: 'Master Data Structures & Algorithms with real-world problems', icon: <Layers size={22} />, path: '/topic/DSA/arrays', filePath: '/content/DSA/arrays.md' },
  { title: 'Object Oriented Programming', desc: 'Object Oriented Principles, SOLID, Design Patterns & Generics', icon: <Code size={22} />, path: '/topic/OOP/oop-fundamentals', filePath: '/content/OOP/oop-fundamentals.md' },
  { title: 'Database Management', desc: 'Relational Models, SQL, Indexing, Transactions & DB Internals', icon: <Database size={22} />, path: '/topic/DBMS/dbms-fundamentals', filePath: '/content/DBMS/dbms-fundamentals.md' },
];

const PROJECTS = [
  { 
    title: 'Web Scraper & AI Tracker', 
    tag: 'New Project', 
    desc: 'Autonomous multi-ATS scraper (25+ patterns, 21 fetchers), 0-token pre-filter, Gemini & Groq multi-key AI ranking, SQLite WAL, and Linux GTK4 GUI.', 
    icon: <Bot size={22} />, 
    path: '/topic/Projects/webscraper-module-01-system-architecture', 
    filePath: '/content/Projects/WebScraper/01_system_architecture_and_data_flow.md' 
  },
  { 
    title: 'FluxDrop P2P Engine', 
    tag: 'Systems C++20', 
    desc: 'Session-based bidirectional C++20 LAN P2P file transfer engine with binary framing, Boost.Asio sockets, multi-tier UDP discovery, libsodium crypto, and full networking deep dives.', 
    icon: <Terminal size={22} />, 
    path: '/topic/Projects/fluxdrop-overview-guide', 
    filePath: '/content/Projects/FluxDrop/README.md' 
  },
  { 
    title: 'Plannify Productivity OS', 
    tag: 'Full-Stack', 
    desc: 'Modern task & habit management platform with delta synchronization, Google Drive cloud backup, and interactive dashboards.', 
    icon: <Cpu size={22} />, 
    path: '/topic/Projects/plannify-frontend-module-1', 
    filePath: '/content/Projects/Plannify/frontend/01_CORE_ARCHITECTURE_AND_NAVIGATION.md' 
  },
  { 
    title: 'EMPLO AI Engine', 
    tag: 'LangGraph AI', 
    desc: 'End-to-end LangGraph.js agentic interview engine, parallel Gemini evaluation & resume AI, Deepgram voice I/O, MediaPipe WASM proctoring, and B2 streaming.', 
    icon: <LayoutTemplate size={22} />, 
    path: '/topic/Projects/emplo-overview-roadmap', 
    filePath: '/content/Projects/EMPLO/README.md' 
  },
];

export default function Home() {
  const navigate = useNavigate();

  return (
    <div className="markdown-body">
      <h1>PrepMaster Systems & Architecture Handbook</h1>
      <p>
        Your comprehensive study guide for systems engineering, core computer science, and production-grade architectures. 
        Select any topic from the sidebar or jump right into the deep-dive guides below.
      </p>

      <h2 style={{ marginTop: '2.5rem', marginBottom: '1rem' }}>Featured Production Architectures</h2>
      <div className="home-grid" style={{ marginTop: '1rem' }}>
        {PROJECTS.map((project, idx) => (
          <div 
            key={idx} 
            className="feature-card" 
            onClick={() => navigate(project.path, { state: { filePath: project.filePath } })}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.75rem' }}>
              <div className="feature-icon" style={{ margin: 0 }}>
                {project.icon}
              </div>
              {project.tag && (
                <span style={{ 
                  fontSize: '0.7rem', 
                  fontWeight: 600, 
                  padding: '0.2rem 0.5rem', 
                  borderRadius: '1rem', 
                  background: 'var(--accent-subtle)', 
                  color: 'var(--accent)',
                  border: '1px solid var(--accent-border)'
                }}>
                  {project.tag}
                </span>
              )}
            </div>
            <h3 style={{ margin: '0 0 0.5rem 0', fontSize: '1.05rem' }}>{project.title}</h3>
            <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: '0.85rem', lineHeight: '1.45' }}>
              {project.desc}
            </p>
          </div>
        ))}
      </div>

      <h2 style={{ marginTop: '3rem', marginBottom: '1rem' }}>Core Computer Science Fundamentals</h2>
      <div className="home-grid" style={{ marginTop: '1rem' }}>
        {CATEGORIES.map((cat, idx) => (
          <div 
            key={idx} 
            className="feature-card" 
            onClick={() => navigate(cat.path, { state: { filePath: cat.filePath } })}
          >
            <div className="feature-icon">
              {cat.icon}
            </div>
            <h3 style={{ margin: '0 0 0.5rem 0', fontSize: '1.05rem' }}>{cat.title}</h3>
            <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: '0.85rem', lineHeight: '1.45' }}>
              {cat.desc}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}
