import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarClock, Check, ExternalLink, LoaderCircle, RefreshCw, Share2, Unlink } from "lucide-react";
import { api } from "../api";
import type {
  SocialAccount,
  SocialPost,
  SocialProvider,
  SocialProviderCapability,
  SocialPublishingAnalytics,
  SocialPublicationJob,
} from "../../server/types";
import "./SocialPublishingPage.css";

const providers: SocialProvider[] = ["instagram", "youtube"];

export default function SocialPublishingPage({ isAdmin }: { isAdmin: boolean }) {
  const [capabilities, setCapabilities] = useState<SocialProviderCapability[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [posts, setPosts] = useState<SocialPost[]>([]);
  const [jobs, setJobs] = useState<SocialPublicationJob[]>([]);
  const [analytics, setAnalytics] = useState<SocialPublishingAnalytics | null>(null);
  const [adminAnalytics, setAdminAnalytics] = useState<SocialPublishingAnalytics | null>(null);
  const [accountId, setAccountId] = useState("");
  const [editingPostId, setEditingPostId] = useState("");
  const [text, setText] = useState("");
  const [mediaUrls, setMediaUrls] = useState("");
  const [scheduledAt, setScheduledAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const reload = useCallback(async () => {
    const [status, connectedAccounts, savedPosts, savedJobs, userAnalytics] = await Promise.all([
      api.getSocialCapabilities(),
      api.listSocialAccounts(),
      api.listSocialPosts(),
      api.listSocialJobs(),
      api.getSocialAnalytics(),
    ]);
    const globalAnalytics = isAdmin ? await api.getAdminSocialAnalytics() : null;
    setCapabilities(status);
    setAccounts(connectedAccounts);
    setPosts(savedPosts);
    setJobs(savedJobs);
    setAnalytics(userAnalytics);
    setAdminAnalytics(globalAnalytics);
    setAccountId((current) => current && connectedAccounts.some((account) => account.id === current)
      ? current
      : connectedAccounts[0]?.id ?? "");
  }, [isAdmin]);

  useEffect(() => {
    let active = true;
    void reload().catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : "Unable to load social publishing.");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [reload]);

  const refresh = async () => {
    setError("");
    try {
      await reload();
      setMessage("Social account and post status refreshed.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to refresh social status.");
    }
  };

  const selectedAccount = accounts.find((account) => account.id === accountId);
  const newestJobByPost = useMemo(() => new Map(jobs.map((job) => [job.postId, job])), [jobs]);

  const connect = async (provider: SocialProvider) => {
    setBusy(true);
    setError("");
    try {
      const result = await api.startSocialOAuth(provider);
      window.location.assign(result.authorizationUrl);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to start social account authorization.");
      setBusy(false);
    }
  };

  const disconnect = async (account: SocialAccount) => {
    setBusy(true);
    setError("");
    try {
      await api.disconnectSocialAccount(account.id);
      await reload();
      if (editingPostId) cancelEdit();
      setMessage(`${account.displayName} disconnected.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to disconnect this account.");
    } finally {
      setBusy(false);
    }
  };

  const savePost = async () => {
    if (!selectedAccount || !text.trim()) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const schedule = scheduledAt ? new Date(scheduledAt).toISOString() : null;
      const content = {
        text: text.trim(),
        ...(mediaUrls.trim() ? { mediaUrls: mediaUrls.split(/\r?\n/).map((url) => url.trim()).filter(Boolean) } : {}),
      };
      if (editingPostId) {
        await api.updateSocialPost(editingPostId, { content, scheduledAt: schedule });
        setMessage("Post updated. Review and approve it again before publication.");
      } else {
        await api.createSocialPost({
          accountId: selectedAccount.id,
          content,
          scheduledAt: schedule,
          idempotencyKey: crypto.randomUUID(),
        });
        setMessage(schedule ? "Scheduled post saved. Approve it before its scheduled time." : "Draft saved. Approve it before publication.");
      }
      cancelEdit();
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to save this post.");
    } finally {
      setBusy(false);
    }
  };

  const approve = async (post: SocialPost) => {
    setBusy(true);
    setError("");
    try {
      await api.approveSocialPost(post.id);
      await reload();
      setMessage("Post approved for its current content.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to approve this post.");
    } finally {
      setBusy(false);
    }
  };

  const publish = async (post: SocialPost) => {
    setBusy(true);
    setError("");
    try {
      const job = await api.queueSocialPost(post.id, crypto.randomUUID());
      await reload();
      if (job.status === "queued") {
        const result = await api.processSocialJob(job.id);
        await reload();
        setMessage(result.status === "published" ? "Post published by the connected provider." : "Publication job finished.");
      }
    } catch (reason) {
      let detail = reason instanceof Error ? reason.message : "Unable to publish this post.";
      try {
        await reload();
      } catch (refreshError) {
        detail += ` Status refresh also failed: ${refreshError instanceof Error ? refreshError.message : "Unknown error."}`;
      }
      setError(detail);
    } finally {
      setBusy(false);
    }
  };

  const processJob = async (job: SocialPublicationJob) => {
    setBusy(true);
    setError("");
    try {
      const result = await api.processSocialJob(job.id);
      await reload();
      setMessage(result.status === "published" ? "Post published by the connected provider." : "Publication job finished.");
    } catch (reason) {
      let detail = reason instanceof Error ? reason.message : "Unable to process this publication job.";
      try {
        await reload();
      } catch (refreshError) {
        detail += ` Status refresh also failed: ${refreshError instanceof Error ? refreshError.message : "Unknown error."}`;
      }
      setError(detail);
    } finally {
      setBusy(false);
    }
  };

  const editPost = (post: SocialPost) => {
    setEditingPostId(post.id);
    setAccountId(post.accountId);
    setText(post.content.text);
    setMediaUrls(post.content.mediaUrls?.join("\n") ?? "");
    setScheduledAt(post.scheduledAt ? toLocalDateTime(post.scheduledAt) : "");
  };

  const cancelEdit = () => {
    setEditingPostId("");
    setText("");
    setMediaUrls("");
    setScheduledAt("");
  };

  if (loading) return <div className="loading-state"><LoaderCircle className="spin" size={22} /> Opening Social Publishing…</div>;

  return (
    <section className="social-page" aria-labelledby="social-title">
      <div className="page-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-dot" /> PUBLISHING · APPROVAL REQUIRED</div>
          <h1 id="social-title">Social Publishing<span className="heading-period">.</span></h1>
          <p className="page-subtitle">Prepare drafts, approve exact content, and publish only through connected official accounts.</p>
        </div>
        <span className="social-safety-pill"><Check size={13} /> Human approval required</span>
      </div>

      {error && <div className="error-banner" role="alert">{error}</div>}
      {message && <div className="success-banner" role="status">{message}</div>}

      {analytics && <div className="social-metrics" aria-label="Social publishing metrics">
        <Metric label="Drafts" value={analytics.postsByStatus.draft} />
        <Metric label="Scheduled" value={analytics.postsByStatus.scheduled} />
        <Metric label="Published" value={analytics.postsByStatus.published} />
        <Metric label="Failed jobs" value={analytics.jobsByStatus.failed} />
      </div>}
      {isAdmin && adminAnalytics && <section className="social-card social-admin-metrics">
        <div className="social-card-heading"><div><span>ADMIN · AGGREGATE ONLY</span><strong>Publishing operations</strong></div><span>{adminAnalytics.totalPosts} posts · {adminAnalytics.totalJobs} jobs</span></div>
        <p>Counts include all accounts but do not expose other users' captions, media URLs, or account details.</p>
        <div className="social-admin-statuses">{Object.entries(adminAnalytics.jobsByStatus).map(([status, count]) =>
          <span key={status}>{status}: <strong>{count}</strong></span>)}</div>
      </section>}

      <section className="social-card">
        <div className="social-card-heading"><div><span>OFFICIAL CONNECTIONS</span><strong>Accounts</strong></div><button type="button" className="button button-quiet" onClick={() => void refresh()} disabled={busy}><RefreshCw size={13} />Refresh</button></div>
        <div className="social-provider-grid">
          {providers.map((provider) => {
            const capability = capabilities.find((item) => item.provider === provider);
            const connected = accounts.filter((account) => account.provider === provider);
            return <article className="social-provider" key={provider}>
              <div><strong>{provider === "instagram" ? "Instagram" : "YouTube"}</strong><span>{capability?.message ?? "Provider status unavailable."}</span></div>
              <button type="button" className="button button-secondary" disabled={!capability?.oauthConfigured || busy} onClick={() => void connect(provider)}>
                Connect account
              </button>
              {connected.map((account) => <div className="social-account" key={account.id}>
                <span>{account.displayName}</span>
                <button type="button" className="button button-quiet" aria-label={`Disconnect ${account.displayName}`} disabled={busy} onClick={() => void disconnect(account)}><Unlink size={13} /></button>
              </div>)}
              {!capability?.oauthConfigured && <small className="social-disabled-help">Configure approved OAuth credentials and a provider adapter on the server to enable this connection.</small>}
            </article>;
          })}
        </div>
      </section>

      <div className="social-layout">
        <section className="social-card">
          <div className="social-card-heading"><div><span>COMPOSE</span><strong>{editingPostId ? "Edit approved content" : "Create a post"}</strong></div><CalendarClock size={16} /></div>
          <div className="social-form">
            <label>Connected account<select value={accountId} onChange={(event) => setAccountId(event.target.value)} disabled={Boolean(editingPostId)}>
              <option value="">Choose an account</option>
              {accounts.map((account) => <option key={account.id} value={account.id}>{account.displayName} · {account.provider}</option>)}
            </select></label>
            <label>Post text<textarea rows={6} maxLength={5000} value={text} onChange={(event) => setText(event.target.value)} placeholder="Write the approved caption or description." /></label>
            <label>Public media URLs, one per line<textarea rows={3} value={mediaUrls} onChange={(event) => setMediaUrls(event.target.value)} placeholder="https://example.com/public-image.jpg" /></label>
            <label>Schedule (optional)<input type="datetime-local" value={scheduledAt} onChange={(event) => setScheduledAt(event.target.value)} /></label>
            <div className="social-form-actions">
              <button type="button" className="button button-primary" disabled={!selectedAccount || !text.trim() || busy} onClick={() => void savePost()}>
                {busy ? <LoaderCircle className="spin" size={14} /> : null}{editingPostId ? "Save changes" : scheduledAt ? "Save schedule" : "Save draft"}
              </button>
              {editingPostId && <button type="button" className="button button-quiet" onClick={cancelEdit}>Cancel edit</button>}
            </div>
            <small>Changing a post invalidates its previous approval. Media must be publicly reachable by the connected provider; uploads are not sent automatically.</small>
          </div>
        </section>

        <section className="social-card">
          <div className="social-card-heading"><div><span>CONTENT CALENDAR</span><strong>Drafts and scheduled posts</strong></div><span>{posts.length} posts</span></div>
          {posts.length ? <div className="social-post-list">
            {posts.map((post) => {
              const job = newestJobByPost.get(post.id);
              const postCapability = capabilities.find((item) => item.provider === post.provider);
              const publishable = post.approvedAt && (post.status === "draft" || post.status === "scheduled")
                && (!post.scheduledAt || new Date(post.scheduledAt).getTime() <= Date.now());
              return <article className="social-post" key={post.id}>
                <div className="social-post-meta"><strong>{post.provider} · {post.status}</strong><span>{post.scheduledAt ? new Date(post.scheduledAt).toLocaleString() : "No schedule"}</span></div>
                <p>{post.content.text}</p>
                {post.content.mediaUrls?.map((url) => <a href={url} target="_blank" rel="noreferrer" key={url}><ExternalLink size={12} />{url}</a>)}
                <div className="social-post-actions">
                  {(post.status === "draft" || post.status === "scheduled") && <button type="button" className="button button-quiet" disabled={busy} onClick={() => editPost(post)}>Edit</button>}
                  {!post.approvedAt && (post.status === "draft" || post.status === "scheduled") && <button type="button" className="button button-secondary" disabled={busy} onClick={() => void approve(post)}>Approve</button>}
                  {publishable && <button type="button" className="button button-primary" disabled={busy || !postCapability?.publishingConfigured} onClick={() => void publish(post)}>Queue publication</button>}
                  {post.approvedAt && !publishable && post.scheduledAt && post.status === "scheduled" && <span>Approved · waiting for schedule</span>}
                </div>
                {job && <div className={`social-job-status is-${job.status}`}>
                  <span>Publication: {job.status}{job.errorMessage ? ` · ${job.errorMessage}` : ""}</span>
                  {job.status === "queued" && <button type="button" className="button button-quiet" disabled={busy} onClick={() => void processJob(job)}>Process now</button>}
                  {job.providerPostUrl && <a href={job.providerPostUrl} target="_blank" rel="noreferrer">View post <ExternalLink size={12} /></a>}
                </div>}
              </article>;
            })}
          </div> : <div className="social-empty"><Share2 size={20} /><span>No social drafts yet. Connect an account or prepare content when one is available.</span></div>}
        </section>
      </div>
    </section>
  );
}

function toLocalDateTime(value: string): string {
  const date = new Date(value);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function Metric({ label, value }: { label: string; value: number }) {
  return <article className="social-metric"><span>{label}</span><strong>{value}</strong></article>;
}
