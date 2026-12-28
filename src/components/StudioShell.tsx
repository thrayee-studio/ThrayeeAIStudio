import { useState } from "react";
import {
  Bell,
  Check,
  ChevronDown,
  CircleHelp,
  Clapperboard,
  FolderKanban,
  Image,
  Leaf,
  LogOut,
  PanelsTopLeft,
  Settings,
  Share2,
  Sparkles,
  UserRound,
} from "lucide-react";
import type { AuthUser } from "../../server/types";

export type StudioSection =
  | "dashboard"
  | "projects"
  | "project"
  | "ai-photo"
  | "creative"
  | "video"
  | "social"
  | "approvals"
  | "media"
  | "settings";

const navigation: Array<{ id: StudioSection; label: string; icon: typeof PanelsTopLeft }> = [
  { id: "dashboard", label: "Dashboard", icon: PanelsTopLeft },
  { id: "projects", label: "Projects", icon: FolderKanban },
  { id: "ai-photo", label: "AI Photo Studio", icon: Sparkles },
  { id: "creative", label: "Creative Studio", icon: Image },
  { id: "video", label: "Video Studio", icon: Clapperboard },
  { id: "social", label: "Social Publishing", icon: Share2 },
  { id: "approvals", label: "Approval Center", icon: Check },
  { id: "media", label: "Media Library", icon: Image },
];

const titles: Record<StudioSection, string> = {
  dashboard: "Dashboard",
  projects: "Projects",
  project: "Project workspace",
  "ai-photo": "AI Photo Studio",
  creative: "Creative Studio",
  video: "Video Studio",
  social: "Social Publishing",
  approvals: "Approval Center",
  media: "Media Library",
  settings: "Settings",
};

interface StudioShellProps {
  user: AuthUser;
  section: StudioSection;
  onNavigate: (section: StudioSection) => void;
  onLogout: () => void;
  onCreateProject: () => void;
  children: React.ReactNode;
}

export default function StudioShell({
  user, section, onNavigate, onLogout, onCreateProject, children,
}: StudioShellProps) {
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const activeSection = section === "project" ? "projects" : section;
  const initials = user.displayName.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand-lockup" href="/" aria-label="Thrayee Studio home">
          <span className="brand-mark"><Leaf size={19} strokeWidth={1.7} /></span>
          <span className="brand-name">thrayee<span>studio</span></span>
        </a>
        <div className="workspace-label">WORKSPACE</div>
        <nav className="sidebar-navigation" aria-label="Main navigation">
          {navigation.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={`nav-item ${activeSection === id ? "active" : ""}`}
              aria-current={activeSection === id ? "page" : undefined}
              onClick={() => onNavigate(id)}
            >
              <Icon size={16} strokeWidth={1.7} /><span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button className="nav-item settings-nav" aria-current={section === "settings" ? "page" : undefined} onClick={() => onNavigate("settings")}>
            <Settings size={16} strokeWidth={1.7} /><span>Settings</span>
          </button>
          <div className="help-card">
            <span className="help-icon"><CircleHelp size={17} /></span>
            <span><strong>Made for landscapes</strong><small>Keep every detail true to the project.</small></span>
          </div>
          <div className="profile-row">
            <div className="profile-avatar">{initials || <UserRound size={15} />}</div>
            <div className="profile-copy"><strong>{user.displayName}</strong><span>{user.email}</span></div>
          </div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumb"><span>Thrayee Studio</span><span className="breadcrumb-separator">/</span><strong>{titles[section]}</strong></div>
          <div className="topbar-actions">
            {section !== "settings" && section !== "project" && (
              <button className="button button-primary topbar-new-project" onClick={onCreateProject}>+ New project</button>
            )}
            <div className="topbar-popover-wrap">
              <button className={`topbar-icon-button ${notificationsOpen ? "is-open" : ""}`} aria-label="Notifications" aria-expanded={notificationsOpen} onClick={() => { setNotificationsOpen((open) => !open); setProfileOpen(false); }}>
                <Bell size={17} />
              </button>
              {notificationsOpen && (
                <div className="topbar-popover notification-popover">
                  <strong>Notifications</strong>
                  <div className="notification-empty"><Bell size={19} /><span>You’re all caught up.</span><small>Processing and approval updates will appear here when those workflows are available.</small></div>
                </div>
              )}
            </div>
            <div className="topbar-popover-wrap">
              <button className="topbar-profile-button" aria-label="Account menu" aria-expanded={profileOpen} onClick={() => { setProfileOpen((open) => !open); setNotificationsOpen(false); }}>
                <span className="profile-avatar profile-avatar-small">{initials || "T"}</span><ChevronDown size={14} />
              </button>
              {profileOpen && (
                <div className="topbar-popover profile-popover">
                  <div className="popover-user"><strong>{user.displayName}</strong><span>{user.email}</span></div>
                  <button onClick={() => { onNavigate("settings"); setProfileOpen(false); }}><Settings size={15} />Account settings</button>
                  <button onClick={onLogout}><LogOut size={15} />Sign out</button>
                </div>
              )}
            </div>
          </div>
        </header>
        <div className="page-content">{children}</div>
      </main>
      {(notificationsOpen || profileOpen) && <button className="popover-dismiss" aria-label="Close menu" onClick={() => { setNotificationsOpen(false); setProfileOpen(false); }} />}
    </div>
  );
}

export { titles };
