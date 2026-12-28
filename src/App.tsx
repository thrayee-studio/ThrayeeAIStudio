import { useCallback, useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { ApiRequestError, api, type ProjectInput } from "./api";
import AuthScreen from "./components/AuthScreen";
import DatabaseFreeScreen from "./components/DatabaseFreeScreen";
import ProjectDialog from "./components/ProjectDialog";
import StudioShell, { type StudioSection } from "./components/StudioShell";
import DashboardPage from "./pages/DashboardPage";
import AIPhotoStudioPage from "./pages/AIPhotoStudioPage";
import CreativeStudioPage from "./pages/CreativeStudioPage";
import MediaLibraryPage from "./pages/MediaLibraryPage";
import ProjectWorkspacePage from "./pages/ProjectWorkspacePage";
import ProjectsPage from "./pages/ProjectsPage";
import SettingsPage from "./pages/SettingsPage";
import VideoStudioPage from "./pages/VideoStudioPage";
import SocialPublishingPage from "./pages/SocialPublishingPage";
import ApprovalCenterPage from "./pages/ApprovalCenterPage";
import type { AuthUser, Project } from "../server/types";

function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [setupEnabled, setSetupEnabled] = useState(false);
  const [databaseFree, setDatabaseFree] = useState(false);
  const [bootstrapping, setBootstrapping] = useState(true);
  const [section, setSection] = useState<StudioSection>("dashboard");
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [campaignToOpen, setCampaignToOpen] = useState<string | null>(null);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [savingProject, setSavingProject] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const bootstrap = async () => {
      try {
        const runtime = await api.getRuntimeStatus();
        if (!runtime.persistentData) {
          if (active) setDatabaseFree(true);
          return;
        }
        const status = await api.getSetupStatus();
        if (!active) return;
        setSetupRequired(status.setupRequired);
        setSetupEnabled(status.setupEnabled);
        if (!status.setupRequired) {
          try {
            const session = await api.getCurrentUser();
            if (active) setUser(session.user);
          } catch (reason) {
            if (!(reason instanceof ApiRequestError && reason.status === 401) && active) {
              setError(reason instanceof Error ? reason.message : "Unable to restore the current session.");
            }
          }
        }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : "Unable to connect to the studio.");
      } finally {
        if (active) setBootstrapping(false);
      }
    };
    void bootstrap();
    return () => { active = false; };
  }, []);

  const authenticated = (nextUser: AuthUser) => {
    setUser(nextUser);
    setSetupRequired(false);
    setError("");
    setSection("dashboard");
  };

  const logout = async () => {
    setError("");
    try {
      await api.logout();
      setUser(null);
      setSelectedProject(null);
      setSection("dashboard");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to sign out.");
    }
  };

  const openProject = (project: Project) => {
    setSelectedProject(project);
    setSection("project");
    setError("");
  };

  const openProjectById = async (projectId: string) => {
    try {
      openProject(await api.getProject(projectId));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to open the project.");
    }
  };

  const openCampaignById = (campaignId: string) => {
    setCampaignToOpen(campaignId);
    setSection("creative");
  };
  const clearCampaignToOpen = useCallback(() => setCampaignToOpen(null), []);

  const openCreateDialog = () => {
    setEditingProject(null);
    setProjectDialogOpen(true);
  };

  const openEditDialog = (project: Project) => {
    setEditingProject(project);
    setProjectDialogOpen(true);
  };

  const saveProject = async (values: ProjectInput) => {
    setSavingProject(true);
    try {
      const saved = editingProject
        ? await api.updateProject(editingProject.id, values)
        : await api.createProject(values);
      setSelectedProject(saved);
      setProjectDialogOpen(false);
      setEditingProject(null);
      setSection("project");
    } finally {
      setSavingProject(false);
    }
  };

  if (bootstrapping) {
    return <main className="boot-screen"><span className="brand-mark"><LoaderCircle className="spin" size={18} /></span><span>Opening your studio…</span></main>;
  }
  if (databaseFree) return <DatabaseFreeScreen />;
  if (!user) {
    return (
      <>
        {error && <div className="connection-banner" role="alert">{error}</div>}
        <AuthScreen setupRequired={setupRequired} setupEnabled={setupEnabled} onAuthenticated={authenticated} />
      </>
    );
  }

  const renderPage = () => {
    if (section === "dashboard") {
      return <DashboardPage onOpenProject={openProject} onCreateProject={openCreateDialog} onViewProjects={() => setSection("projects")} />;
    }
    if (section === "projects") {
      return <ProjectsPage onOpenProject={openProject} onCreateProject={openCreateDialog} />;
    }
    if (section === "project" && selectedProject) {
      return <ProjectWorkspacePage
        project={selectedProject}
        onProjectChange={setSelectedProject}
        onEdit={openEditDialog}
        onBack={() => setSection("projects")}
      />;
    }
    if (section === "media") return <MediaLibraryPage onOpenProject={(id) => void openProjectById(id)} />;
    if (section === "settings") return <SettingsPage user={user} onUserUpdated={setUser} />;
    if (section === "ai-photo") return <AIPhotoStudioPage />;
    if (section === "creative") return <CreativeStudioPage
      initialCampaignId={campaignToOpen}
      onInitialCampaignOpened={clearCampaignToOpen}
    />;
    if (section === "video") return <VideoStudioPage />;
    if (section === "social") return <SocialPublishingPage isAdmin={user.role === "admin"} />;
    if (section === "approvals") return <ApprovalCenterPage
      onOpenProject={(projectId) => void openProjectById(projectId)}
      onNavigate={(nextSection) => setSection(nextSection)}
      onOpenCreative={openCampaignById}
    />;
    return <DashboardPage onOpenProject={openProject} onCreateProject={openCreateDialog} onViewProjects={() => setSection("projects")} />;
  };

  return (
    <>
      <StudioShell
        user={user}
        section={section}
        onNavigate={(nextSection) => { setError(""); setSection(nextSection); }}
        onLogout={() => void logout()}
        onCreateProject={openCreateDialog}
      >
        {error && <div className="error-banner" role="alert"><span>{error}</span><button aria-label="Dismiss error" onClick={() => setError("")}>×</button></div>}
        {renderPage()}
      </StudioShell>
      {projectDialogOpen && <ProjectDialog project={editingProject} saving={savingProject} onClose={() => setProjectDialogOpen(false)} onSubmit={saveProject} />}
    </>
  );
}

export default App;
