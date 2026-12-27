# Build stage
FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .

# The build downloads the OCR languages (170 MB) into the image. To include only some
# of them: docker build --build-arg OCR_LANGUAGES=eng,ind .
ARG OCR_LANGUAGES=""
ENV OCR_LANGUAGES=$OCR_LANGUAGES
# The same for the models of the AI text recognition (100 MB), for example
# --build-arg OCR_AI_MODELS=latin,chinese, or OCR_AI_MODELS=none to leave it out.
ARG OCR_AI_MODELS=""
ENV OCR_AI_MODELS=$OCR_AI_MODELS
# And for the fonts of the PDF editor (50 MB), for example --build-arg EDITOR_FONTS=latin,serif,mono.
ARG EDITOR_FONTS=""
ENV EDITOR_FONTS=$EDITOR_FONTS

# Build without type checking (vite build only)
RUN npm run build -- --mode production

# Production stage
FROM nginx:alpine

COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/nginx.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]