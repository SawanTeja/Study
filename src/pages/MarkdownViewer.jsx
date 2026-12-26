import React, { useEffect, useState, useMemo } from 'react';
import { useLocation, useParams, useNavigate, Link } from 'react-router-dom';
import { SECTIONS, flattenItems } from '../components/Sidebar';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Copy, Check } from 'lucide-react';
import { useTheme } from '../context/ThemeContext';

const Mermaid = React.lazy(() => import('../components/Mermaid'));
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { vscDarkPlus, oneLight } from 'react-syntax-highlighter/dist/esm/styles/prism';

const WEBSCRAPER_GUIDE_MAP = {
  '01_system_architecture_and_data_flow.md': '/topic/Projects/webscraper-module-01-system-architecture',
  '02_libraries_internals_and_usage_guide.md': '/topic/Projects/webscraper-module-02-libraries-internals',
  '03_ats_parsing_and_direct_ingestion_engine.md': '/topic/Projects/webscraper-module-03-ats-parsing-ingestion',
  '04_company_discovery_and_massive_harvesting_engine.md': '/topic/Projects/webscraper-module-04-company-discovery-harvesting',
  '05_browser_automation_and_stealth_engine.md': '/topic/Projects/webscraper-module-05-browser-stealth',
  '06_deterministic_zero_token_filtering_engine.md': '/topic/Projects/webscraper-module-06-deterministic-filtering',
  '07_ai_extraction_ranking_and_quota_engine.md': '/topic/Projects/webscraper-module-07-ai-extraction-ranking',
  '08_concurrency_async_and_process_lifecycle_engine.md': '/topic/Projects/webscraper-module-08-concurrency-async-lifecycle',
  '09_storage_sqlite_wal_and_persistence_engine.md': '/topic/Projects/webscraper-module-09-storage-sqlite-wal',
  '10_gtk4_gui_and_end_to_end_study_handbook.md': '/topic/Projects/webscraper-module-10-gtk4-gui-handbook',
};

const EMPLO_GUIDE_MAP = {
  'README.md': '/topic/Projects/emplo-overview-roadmap',
  '01_System_Architecture_and_Data_Flow.md': '/topic/Projects/emplo-module-01-system-architecture',
  '02_LangGraph_JS_Deep_Dive.md': '/topic/Projects/emplo-module-02-langgraph-deep-dive',
  '03_LangChain_Gemini_and_Structured_Outputs.md': '/topic/Projects/emplo-module-03-langchain-gemini-zod',
  '04_Live_Interview_Engine_Internals.md': '/topic/Projects/emplo-module-04-live-interview-engine',
  '05_Parallel_Evaluation_and_Resume_Agents.md': '/topic/Projects/emplo-module-05-evaluation-resume-agents',
  '06_Voice_Media_Proctoring_and_Crash_Recovery.md': '/topic/Projects/emplo-module-06-voice-media-proctoring',
  '07_Concurrency_Locking_and_Fault_Tolerance.md': '/topic/Projects/emplo-module-07-concurrency-fault-tolerance',
  '08_Backend_and_Frontend_Library_Encyclopedia.md': '/topic/Projects/emplo-module-08-library-encyclopedia',
  '09_Testing_Debugging_and_Extending_the_Engine.md': '/topic/Projects/emplo-module-09-testing-debugging-extending',
  '10_Benchmarking_Performance_and_Interview_Defense.md': '/topic/Projects/emplo-module-10-benchmarking-interview-defense',
};

const FLUXDROP_GUIDE_MAP = {
  'README.md': '/topic/Projects/fluxdrop-overview-guide',
  '01_architecture_and_overview.md': '/topic/Projects/fluxdrop-module-01-architecture-overview',
  '02_c_api_and_integration.md': '/topic/Projects/fluxdrop-module-02-c-api-integration',
  '03_protocol_and_packet_serialization.md': '/topic/Projects/fluxdrop-module-03-protocol-serialization',
  '04_security_and_cryptography.md': '/topic/Projects/fluxdrop-module-04-security-cryptography',
  '05_boost_asio_and_networking_deep_dive.md': '/topic/Projects/fluxdrop-module-05-boost-asio-networking',
  '06_device_discovery_subsystem.md': '/topic/Projects/fluxdrop-module-06-device-discovery',
  '07_transfer_engine_and_resumption.md': '/topic/Projects/fluxdrop-module-07-transfer-engine-resumption',
  '08_bidirectional_session_manager.md': '/topic/Projects/fluxdrop-module-08-bidirectional-session',
  '09_concurrency_threading_and_synchronization.md': '/topic/Projects/fluxdrop-module-09-concurrency-threading',
  '10_testing_tooling_and_third_party_libraries.md': '/topic/Projects/fluxdrop-module-10-testing-tooling',
  '11_computer_networks_concepts_encyclopedia.md': '/topic/Projects/fluxdrop-module-11-computer-networks-encyclopedia',
  '12_end_to_end_packet_and_module_walkthrough.md': '/topic/Projects/fluxdrop-module-12-end-to-end-walkthrough',
};

function CodeBlock({ language, value, isDark }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error('Failed to copy', e);
    }
  };

  return (
    <div className="code-block-wrapper">
      <div className="code-block-header">
        <span className="code-block-lang">{language || 'code'}</span>
        <button
          type="button"
          className="code-copy-btn"
          onClick={handleCopy}
          title={copied ? 'Copied to clipboard!' : 'Copy code'}
          aria-label={copied ? 'Code copied' : 'Copy code to clipboard'}
        >
          {copied ? (
            <>
              <Check size={13} />
              <span>Copied!</span>
            </>
          ) : (
            <>
              <Copy size={13} />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <div className="code-block-content">
        <SyntaxHighlighter
          language={language || 'text'}
          style={isDark ? vscDarkPlus : oneLight}
          customStyle={{
            margin: 0,
            padding: '1rem 1.25rem',
            background: 'transparent',
            fontSize: '0.875rem'
          }}
          PreTag="div"
        >
          {value}
        </SyntaxHighlighter>
      </div>
    </div>
  );
}

export default function MarkdownViewer() {
  const { isDark } = useTheme();
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const location = useLocation();
  const { category, topic } = useParams();
  const navigate = useNavigate();

  // Flatten items to compute next and prev (recursively supporting nested subgroups)
  const allItems = useMemo(() => SECTIONS.flatMap(section => 
    flattenItems(section.items, section.category)
  ), []);

  const currentPath = `/topic/${category}/${topic}`;
  const currentIndex = allItems.findIndex(item => item.routePath === currentPath);

  const prevItem = currentIndex > 0 ? allItems[currentIndex - 1] : null;
  const nextItem = currentIndex < allItems.length - 1 && currentIndex !== -1 ? allItems[currentIndex + 1] : null;

  useEffect(() => {
    // Determine file path: prefer location.state, fallback to matched item path, or default convention
    const matchedItem = allItems.find(item => item.routePath === currentPath);
    const filePath = location.state?.filePath || matchedItem?.path || `/content/${category}/${topic}.md`;
    
    setLoading(true);
    fetch(filePath)
      .then((res) => {
        if (!res.ok) {
          throw new Error('Markdown file not found');
        }
        return res.text();
      })
      .then((text) => {
        setContent(text);
        setLoading(false);
      })
      .catch((err) => {
        setContent(`# 404 - Not Found\n\nThe requested content could not be loaded.\n\nError: ${err.message}`);
        setLoading(false);
      });
  }, [location.state, category, topic, currentPath, allItems]);

  if (loading) {
    return (
      <div className="loading-container">
        <div className="spinner"></div>
        <p>Loading content...</p>
      </div>
    );
  }

  return (
    <div className="markdown-body">
      <Markdown 
        remarkPlugins={[remarkGfm]}
        components={{
          a({node: _node, href, children, ...props}) {
            let targetHref = href || '';

            if (targetHref.startsWith('file:///home/sawan/Tejashvi/FluxDrop/Engine/Guide/')) {
              const [filename, hash] = targetHref.split('/').pop().split('#');
              if (FLUXDROP_GUIDE_MAP[filename]) {
                targetHref = hash ? `${FLUXDROP_GUIDE_MAP[filename]}#${hash}` : FLUXDROP_GUIDE_MAP[filename];
              } else {
                targetHref = targetHref.replace('file:///home/sawan/Tejashvi/FluxDrop/', 'https://github.com/SawanTeja/FluxDrop/blob/main/');
              }
            } else if (targetHref.startsWith('file:///home/sawan/Tejashvi/FluxDrop/')) {
              targetHref = targetHref.replace('file:///home/sawan/Tejashvi/FluxDrop/', 'https://github.com/SawanTeja/FluxDrop/blob/main/');
            } else if (targetHref.startsWith('file:///home/sawan/Tejashvi/web-scraper-job-search/Guide/')) {
              const filename = targetHref.split('/').pop().split('#')[0];
              if (WEBSCRAPER_GUIDE_MAP[filename]) {
                targetHref = WEBSCRAPER_GUIDE_MAP[filename];
              } else {
                targetHref = targetHref.replace('file:///home/sawan/Tejashvi/web-scraper-job-search/', 'https://github.com/SawanTeja/web-scraper-job-search/blob/main/');
              }
            } else if (targetHref.startsWith('file:///home/sawan/Tejashvi/web-scraper-job-search/')) {
              targetHref = targetHref.replace('file:///home/sawan/Tejashvi/web-scraper-job-search/', 'https://github.com/SawanTeja/web-scraper-job-search/blob/main/');
            } else if (topic?.startsWith('webscraper-')) {
              if (targetHref.startsWith('./')) {
                const [relFile, hash] = targetHref.slice(2).split('#');
                if (WEBSCRAPER_GUIDE_MAP[relFile]) {
                  targetHref = hash ? `${WEBSCRAPER_GUIDE_MAP[relFile]}#${hash}` : WEBSCRAPER_GUIDE_MAP[relFile];
                }
              } else if (targetHref.startsWith('../')) {
                targetHref = `https://github.com/SawanTeja/web-scraper-job-search/blob/main/${targetHref.slice(3)}`;
              }
            } else if (topic?.startsWith('emplo-')) {
              if (targetHref.startsWith('./')) {
                const [relFile, hash] = targetHref.slice(2).split('#');
                if (EMPLO_GUIDE_MAP[relFile]) {
                  targetHref = hash ? `${EMPLO_GUIDE_MAP[relFile]}#${hash}` : EMPLO_GUIDE_MAP[relFile];
                }
              } else if (targetHref.startsWith('../emplo-')) {
                return <code title={targetHref}>{children}</code>;
              }
            } else if (topic?.startsWith('fluxdrop-')) {
              if (targetHref.startsWith('./')) {
                const [relFile, hash] = targetHref.slice(2).split('#');
                if (FLUXDROP_GUIDE_MAP[relFile]) {
                  targetHref = hash ? `${FLUXDROP_GUIDE_MAP[relFile]}#${hash}` : FLUXDROP_GUIDE_MAP[relFile];
                }
              }
            }

            if (targetHref.startsWith('/')) {
              return (
                <Link to={targetHref} {...props}>
                  {children}
                </Link>
              );
            }

            const isExternal = targetHref.startsWith('http://') || targetHref.startsWith('https://');
            return (
              <a
                href={targetHref}
                target={isExternal ? '_blank' : undefined}
                rel={isExternal ? 'noopener noreferrer' : undefined}
                {...props}
              >
                {children}
              </a>
            );
          },
          code({node: _node, inline, className, children, ...props}) {
            const match = /language-(\w+)/.exec(className || '');
            if (!inline && match && match[1] === 'mermaid') {
              return (
                <React.Suspense fallback={
                  <div className="mermaid-loading">
                    <div className="spinner" style={{ width: 24, height: 24 }}></div>
                  </div>
                }>
                  <Mermaid chart={String(children).replace(/\n$/, '')} />
                </React.Suspense>
              );
            }
            if (!inline && match) {
              return (
                <CodeBlock 
                  language={match[1]} 
                  value={String(children).replace(/\n$/, '')} 
                  isDark={isDark} 
                />
              );
            }
            return (
              <code {...props} className={className}>
                {children}
              </code>
            );
          }
        }}
      >
        {content}
      </Markdown>

      <div className="content-navigation">
        {prevItem ? (
          <button 
            type="button"
            className="nav-btn"
            onClick={() => navigate(prevItem.routePath, { state: { filePath: prevItem.path } })}
          >
            &larr; Previous<br/>
            <span>{prevItem.name}</span>
          </button>
        ) : <div></div>}
        
        {nextItem ? (
          <button 
            type="button"
            className="nav-btn nav-btn-next"
            onClick={() => navigate(nextItem.routePath, { state: { filePath: nextItem.path } })}
          >
            Next &rarr;<br/>
            <span>{nextItem.name}</span>
          </button>
        ) : <div></div>}
      </div>
    </div>
  );
}
