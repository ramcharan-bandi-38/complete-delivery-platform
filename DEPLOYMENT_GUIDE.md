# Complete Installation, Testing & Deployment Runbook

## 1. Prerequisites

* **Docker Engine 24+** & **Docker Compose v2+**
* **Node.js 20 LTS** & **npm**
* **Flutter SDK 3.22+** (Android SDK / Xcode for mobile builds)
* **k6** (for load testing `1,000` to `50,000` concurrent users)
* **kubectl** & **Kubernetes Cluster** (EKS / GKE / AKS for production horizontal autoscaling)

## 2. Environment Configuration

1. Copy the backend environment template:
   ```bash
   cp apps/backend/.env.example apps/backend/.env
