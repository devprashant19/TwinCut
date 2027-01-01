# Virtax Cluster Config & State Directory

- Never commit `cluster.toml` or `.virtax-state/` to Git. Both are excluded in `.gitignore`.
- Always run `virtax-install` from a private directory outside the repository and container build contexts.
- Use `experiment/infra/virtax/cluster.example.toml` as an inert reference template only.
- Match `vx` CLI, `@twincut/virtax` (`virtax` SDK), and cluster control-plane versions exactly.
